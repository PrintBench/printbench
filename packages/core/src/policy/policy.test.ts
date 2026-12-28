// @covers USER-002
// @contract core/policy
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ACTION_MINIMUM_ROLE,
  PolicyError,
  ROLES,
  assertCan,
  assertCanTriggerScan,
  can,
  roleAtLeast,
} from './policy'
import type { Action, PolicyUser } from './policy'

const admin: PolicyUser = { id: 'u-admin', role: ROLES.admin }
const member: PolicyUser = { id: 'u-member', role: ROLES.member }
const viewer: PolicyUser = { id: 'u-viewer', role: ROLES.viewer }

describe('roleAtLeast', () => {
  it('is hierarchical', () => {
    expect(roleAtLeast(ROLES.admin, ROLES.viewer)).toBe(true)
    expect(roleAtLeast(ROLES.member, ROLES.viewer)).toBe(true)
    expect(roleAtLeast(ROLES.viewer, ROLES.member)).toBe(false)
    expect(roleAtLeast(ROLES.member, ROLES.admin)).toBe(false)
  })

  it('treats missing or unknown roles as no access', () => {
    expect(roleAtLeast(null, ROLES.viewer)).toBe(false)
    expect(roleAtLeast(undefined, ROLES.viewer)).toBe(false)
    // A role string that is not one of ours must never grant anything.
    expect(roleAtLeast('superuser' as never, ROLES.viewer)).toBe(false)
  })
})

describe('can', () => {
  it('denies anonymous users everything', () => {
    for (const action of Object.keys(ACTION_MINIMUM_ROLE) as Action[]) {
      expect(can(null, action)).toBe(false)
      expect(can(undefined, action)).toBe(false)
    }
  })

  it('denies a banned user everything, even an admin', () => {
    const banned: PolicyUser = { id: 'u', role: ROLES.admin, banned: true }
    for (const action of Object.keys(ACTION_MINIMUM_ROLE) as Action[]) {
      expect(can(banned, action)).toBe(false)
    }
  })

  it('denies unknown roles everything', () => {
    const odd: PolicyUser = { id: 'u', role: 'root' }
    expect(can(odd, 'model:view')).toBe(false)
  })

  it('lets viewers read but not curate', () => {
    expect(can(viewer, 'model:view')).toBe(true)
    expect(can(viewer, 'file:download')).toBe(true)
    expect(can(viewer, 'model:edit')).toBe(false)
    expect(can(viewer, 'file:upload')).toBe(false)
    expect(can(viewer, 'print:log')).toBe(false)
  })

  it('lets members curate but not administer', () => {
    expect(can(member, 'model:edit')).toBe(true)
    expect(can(member, 'file:upload')).toBe(true)
    expect(can(member, 'scan:trigger')).toBe(true)
    expect(can(member, 'library:manage')).toBe(false)
    expect(can(member, 'user:manage')).toBe(false)
    expect(can(member, 'settings:manage')).toBe(false)
  })

  it('lets admins do everything', () => {
    for (const action of Object.keys(ACTION_MINIMUM_ROLE) as Action[]) {
      expect(can(admin, action)).toBe(true)
    }
  })

  describe('ownership', () => {
    it('lets a viewer manage their own list', () => {
      expect(can(viewer, 'list:manage', { userId: viewer.id })).toBe(true)
      expect(can(viewer, 'like:toggle', { userId: viewer.id })).toBe(true)
    })

    it("stops a viewer touching someone else's list", () => {
      expect(can(viewer, 'list:manage', { userId: 'someone-else' })).toBe(false)
      expect(can(member, 'list:manage', { userId: 'someone-else' })).toBe(false)
    })

    it("lets an admin manage anyone's list", () => {
      expect(can(admin, 'list:manage', { userId: 'someone-else' })).toBe(true)
    })

    /*
     * A note is somebody's account of what they did. A member may correct
     * their own; rewriting a colleague's is an administrator's call.
     */
    it("lets a member edit their own note but not another member's", () => {
      expect(can(member, 'note:manage', { userId: member.id })).toBe(true)
      expect(can(member, 'note:manage', { userId: 'someone-else' })).toBe(false)
      expect(can(admin, 'note:manage', { userId: 'someone-else' })).toBe(true)
    })

    it("keeps note writing out of a viewer's hands", () => {
      expect(can(viewer, 'note:create')).toBe(false)
      expect(can(member, 'note:create')).toBe(true)
    })

    it('scopes an uploaded photo to whoever uploaded it', () => {
      expect(can(member, 'photo:manage', { userId: member.id })).toBe(true)
      expect(can(member, 'photo:manage', { userId: 'someone-else' })).toBe(false)
      expect(can(admin, 'photo:manage', { userId: 'someone-else' })).toBe(true)
      expect(can(viewer, 'photo:create')).toBe(false)
      expect(can(member, 'photo:create')).toBe(true)
    })

    /*
     * An orphaned note (its author's account is gone) has no owner to defer
     * to, so the role decides on its own.
     */
    it('falls back to the role when a note has no author left', () => {
      expect(can(member, 'note:manage', { userId: null })).toBe(true)
      expect(can(viewer, 'note:manage', { userId: null })).toBe(false)
    })
  })
})

describe('assertCan', () => {
  it('throws a PolicyError naming the action', () => {
    expect(() => assertCan(viewer, 'library:manage')).toThrow(PolicyError)
    try {
      assertCan(viewer, 'library:manage')
    } catch (error) {
      expect((error as PolicyError).action).toBe('library:manage')
    }
  })

  it('is silent when permitted', () => {
    expect(() => assertCan(admin, 'library:manage')).not.toThrow()
  })
})

describe('scan trigger authorization', () => {
  it('allows a member to trigger a normal scan', () => {
    expect(() => assertCanTriggerScan(member)).not.toThrow()
  })

  it('requires library management permission to restore sidecars', () => {
    expect(() => assertCanTriggerScan(member, { restoreSidecars: true })).toThrow(PolicyError)
    expect(() => assertCanTriggerScan(admin, { restoreSidecars: true })).not.toThrow()
  })

  it('requires library management permission to force a scan', () => {
    expect(() => assertCanTriggerScan(member, { force: true })).toThrow(PolicyError)
    expect(() => assertCanTriggerScan(admin, { force: true })).not.toThrow()
  })
})

describe('demo mode', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  const fenced: Action[] = [
    'user:manage',
    'instance:backup',
    'diagnostics:view',
    'printhost:manage',
    'printhost:send',
  ]

  it('fences off accounts, backups, diagnostics and print hosts, even for an admin', () => {
    for (const action of fenced) expect(can(admin, action)).toBe(true)
    vi.stubEnv('PRINTBENCH_DEMO', '1')
    for (const action of fenced) expect(can(admin, action)).toBe(false)
  })

  // The admin UI is the point of the demo, so the rest of it stays reachable.
  it('leaves settings, libraries, the printer list and curation alone', () => {
    vi.stubEnv('PRINTBENCH_DEMO', '1')
    for (const action of [
      'settings:manage',
      'library:manage',
      'printer:manage',
      'file:upload',
      'model:edit',
    ] as const)
      expect(can(admin, action)).toBe(true)
  })

  // The browser cannot read the env var, so the sidebar relies on the flag on the user.
  it('honours the flag on the user where the environment is unreadable', () => {
    expect(can({ ...admin, demo: true }, 'user:manage')).toBe(false)
    expect(can({ ...admin, demo: true }, 'settings:manage')).toBe(true)
  })
})
