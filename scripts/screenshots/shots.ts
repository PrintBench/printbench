/// <reference lib="dom" />
/**
 * Every screen the docs show. `file` matches the path under the docs site's
 * `docs/public/images`.
 *
 * To add one, add an entry: where to go, and anything to click once there.
 */
import type { Locator, Page } from '@playwright/test'

export interface Shot {
  file: string
  url: string
  /** What to do once the page has loaded, to reach the state being shown. */
  act?: (page: Page) => Promise<unknown>
  /** The viewport is 1280 wide; most screens are 800 tall. */
  height?: number
  /** Photograph one element instead of the viewport. */
  element?: (page: Page) => Locator
}

const click = (page: Page, name: string | RegExp) =>
  page
    .getByRole('button', { name, exact: typeof name === 'string' })
    .first()
    .click()

const see = (page: Page, value: string | RegExp) => page.getByText(value).first().waitFor()

/** Puts a heading or section at the top of the window. */
const scrollTo = (page: Page, value: RegExp) =>
  page
    .getByText(value)
    .first()
    .evaluate((element) => {
      element.scrollIntoView({ block: 'start' })
      // Leave a margin, so the first line is not cut by the edge of the window.
      window.scrollBy(0, -24)
    })

/** By its name: a project's address holds an id that differs between runs. */
async function openProject(page: Page) {
  await page.getByRole('link', { name: /^Desk makeover/ }).click()
  // The list names it too, so wait for what only its own page has.
  await page.getByRole('heading', { name: /^Materials/ }).waitFor()
}

/** Steps through the add-library form, stopping at the named step. */
async function addLibrary(page: Page, stop: 'where' | 'folder' | 'preview') {
  await click(page, /^Files I already have/)
  if (stop === 'where') return
  await click(page, /^On this server/)
  await see(page, 'Tabletop')
  if (stop === 'folder') return
  await click(page, 'Choose this folder')
  await click(page, 'Preview what will be indexed')
  await see(page, /sample of what would be created/i)
}

/** Taken before anyone has an account. */
export const SETUP_SHOTS: Shot[] = [{ file: 'getting-started/setup.png', url: '/setup' }]

/** Taken signed in, before there is a library. */
export const EMPTY_SHOTS: Shot[] = [
  {
    file: 'admin/add-library-kind.png',
    url: '/admin/libraries/new',
    act: (page) => see(page, 'What is this library for?'),
  },
  {
    file: 'admin/add-library-where.png',
    url: '/admin/libraries/new',
    act: (page) => addLibrary(page, 'where'),
  },
  {
    file: 'admin/add-library-folder.png',
    url: '/admin/libraries/new',
    act: (page) => addLibrary(page, 'folder'),
  },
  {
    file: 'admin/add-library-preview.png',
    url: '/admin/libraries/new',
    height: 1000,
    act: async (page) => {
      await addLibrary(page, 'preview')
      await scrollTo(page, /folders treated as groups/)
    },
  },
]

/** Taken of the full sample instance. `models` maps a model's name to its page. */
export function shots(models: Record<string, string>): Shot[] {
  const model = (name: string) => models[name] ?? `/models/missing-${name}`

  return [
    { file: 'getting-started/dashboard.png', url: '/' },
    { file: 'guide/dashboard-full.png', url: '/', height: 1500 },
    {
      file: 'guide/command-menu.png',
      url: '/',
      act: async (page) => {
        await page.keyboard.press('ControlOrMeta+k')
        await page.keyboard.type('gear')
        await see(page, /Search everything for/)
        // Results arrive after the menu does.
        await page.locator('.animate-spin').waitFor({ state: 'detached' })
      },
    },

    {
      file: 'guide/spool-weight.png',
      url: '/filaments',
      act: async (page) => {
        await click(page, 'Add spool')
        await page.getByLabel('Weight includes the spool').check()
        await page.getByLabel('Whole spool weight (g)').fill('986')
        await page.getByLabel('Empty spool weight (g)').fill('193')
        await see(page, '793 g filament remaining')
        await scrollTo(page, /Nominal filament weight/)
      },
    },
    {
      file: 'guide/spool-barcode.png',
      url: '/filaments',
      act: async (page) => {
        await click(page, 'Add spool')
        await page.getByLabel('Barcode').fill('198973776067')
        await click(page, 'Look up')
        await see(page, /Filled in from the catalogue/)
      },
    },
    {
      // Only the label: the address beside it is this machine's, with a warning about that.
      file: 'guide/spool-label.png',
      url: '/filaments/labels',
      act: async (page) => {
        await page.getByRole('checkbox', { name: /^Shelf A2/ }).check()
        await page.locator('#label-paper').selectOption('roll-50x30')
      },
      element: (page) => page.locator('.label-page'),
    },
    { file: 'guide/models-grid.png', url: '/models' },
    { file: 'guide/model-page.png', url: model('Cable Clips') },
    { file: 'guide/model-gallery.png', url: model('Fidget Gear Set'), height: 930 },
    {
      file: 'guide/model-viewer.png',
      url: model('Torus Knot Pendant'),
      act: async (page) => {
        await click(page, '3D model')
        await see(page, /triangles$/)
      },
    },
    { file: 'guide/package.png', url: model('Cosmic Duo') },
    {
      file: 'guide/model-collections.png',
      url: model('Cable Clips'),
      act: async (page) => {
        await click(page, 'Collections')
        await see(page, 'New collection')
      },
    },
    {
      file: 'guide/model-edit.png',
      url: model('Drawer Organiser'),
      act: async (page) => {
        await click(page, 'Edit')
        await see(page, 'Licence URL')
      },
    },
    { file: 'guide/model-remix.png', url: model('Bud Vase'), height: 600 },
    {
      file: 'guide/model-edit-remix.png',
      url: model('Bud Vase'),
      act: async (page) => {
        await click(page, 'Edit')
        const search = page.getByRole('searchbox', { name: 'Remix of' })
        await search.fill('tower')
        await see(page, /which is not in my library/)
        await page
          .getByText('Remix of', { exact: true })
          .evaluate((label) => label.scrollIntoView({ block: 'center' }))
      },
    },
    {
      file: 'guide/model-notes.png',
      url: model('Cable Clips'),
      act: (page) => scrollTo(page, /^Notes/),
    },
    {
      file: 'guide/model-print-history.png',
      url: model('Torus Knot Pendant'),
      height: 900,
      act: (page) => scrollTo(page, /^3D models/),
    },
    {
      file: 'guide/print-log-form.png',
      url: model('Phone Stand'),
      height: 1400,
      act: async (page) => {
        await click(page, 'Log a print')
        await see(page, 'How did it come out?')
      },
      element: (page) => page.locator('form').filter({ hasText: 'How did it come out?' }),
    },
    {
      file: 'guide/cost-estimate.png',
      url: model('Phone Stand'),
      height: 1200,
      act: async (page) => {
        await click(page, 'Estimate cost')
        await page.getByLabel('Filament', { exact: true }).selectOption({ index: 1 })
        await page.getByLabel('Weight (g)').fill('62')
        await page.getByLabel('Print time (hours)').fill('3')
        await page.getByLabel('and minutes').fill('20')
        // Out of the last field, or its focus ring is cut by the edge of the picture.
        await page.getByLabel('and minutes').blur()
        await see(page, 'Estimated total')
      },
      element: (page) => page.getByRole('region', { name: 'Cost estimate' }),
    },
    {
      file: 'guide/queue-model.png',
      url: model('Chess Pawn'),
      act: async (page) => {
        await click(page, 'Add this model to the print queue')
        await see(page, 'Add to the print queue')
      },
    },
    {
      file: 'guide/remove-dialog.png',
      url: model('Heart Keychain'),
      act: async (page) => {
        await click(page, 'Remove')
        await see(page, 'Remove from library')
      },
    },
    {
      file: 'guide/open-in-slicer.png',
      url: model('Phone Stand'),
      act: async (page) => {
        await click(page, 'Open in slicer')
        await see(page, 'PrusaSlicer')
      },
    },
    {
      file: 'guide/share.png',
      url: model('Spiral Vase'),
      height: 900,
      // The seed shares this model, so the link is the same on every run.
      act: async (page) => {
        await click(page, 'Shared')
        await see(page, /can view and download/)
      },
    },

    { file: 'guide/search.png', url: '/search?q=vase' },
    { file: 'guide/search-typo.png', url: '/search?q=vasse' },
    {
      file: 'guide/search-filters.png',
      url: '/search',
      height: 900,
      act: async (page) => {
        await page.getByRole('link', { name: /^desk/ }).click()
        await page.waitForURL(/tag=/)
      },
    },

    { file: 'guide/creators.png', url: '/creators' },
    { file: 'guide/tags.png', url: '/tags' },
    { file: 'guide/collections.png', url: '/collections' },
    { file: 'guide/liked.png', url: '/lists' },

    { file: 'guide/queue.png', url: '/queue' },
    {
      file: 'guide/queue-add.png',
      url: '/queue',
      height: 1000,
      act: async (page) => {
        await click(page, 'New request')
        await page.getByRole('radio', { name: /Not in the library yet/ }).check()
        await page.getByRole('textbox', { name: 'What is it?' }).fill('Lamp shade adapter')
        await page.getByRole('textbox', { name: 'Notes' }).fill('E27 to E14, has to take 60 °C.')
        await page.getByRole('combobox', { name: 'Requested by' }).first().fill('Priya')
        await click(page, 'One more')
        await page.getByRole('combobox', { name: 'Material' }).fill('esun pla+')
        await page.getByRole('option', { name: /eSun PLA\+/ }).waitFor()
      },
    },
    {
      file: 'guide/queue-start.png',
      url: '/queue?filter=requested',
      act: async (page) => {
        await click(page, /^Start printing/)
        await see(page, 'Which printer is it going on?')
      },
    },
    {
      file: 'guide/queue-paste.png',
      url: '/queue',
      height: 900,
      act: async (page) => {
        await click(page, 'Paste a list')
        await page
          .getByRole('textbox', { name: 'What needs printing' })
          .fill('Bud Vase x2\n- cable clips x4\n3x heart keychain\nsomething to hold the pens')
        await see(page, /requests will be added/)
      },
    },
    { file: 'guide/projects.png', url: '/projects' },
    {
      file: 'guide/project.png',
      url: '/projects',
      height: 1100,
      act: (page) => openProject(page),
    },
    {
      file: 'guide/project-materials.png',
      url: '/projects',
      act: async (page) => {
        await openProject(page)
        await page
          .getByRole('heading', { name: /^Materials/ })
          .evaluate((element) => element.scrollIntoView({ block: 'center' }))
      },
      element: (page) =>
        page.locator('section').filter({ has: page.getByRole('heading', { name: /^Materials/ }) }),
    },
    {
      file: 'guide/model-projects.png',
      url: model('Cable Clips'),
      act: async (page) => {
        await click(page, 'Projects')
        await page.getByRole('textbox', { name: 'New project' }).waitFor()
      },
    },

    { file: 'guide/prints.png', url: '/prints' },
    {
      file: 'guide/prints-failures.png',
      url: '/prints',
      act: async (page) => {
        await page.getByRole('link', { name: 'Failures', exact: true }).click()
        await page.waitForURL(/\?/)
      },
    },

    { file: 'guide/upload.png', url: '/upload', height: 1250 },
    { file: 'guide/account.png', url: '/settings' },
    {
      file: 'guide/choose-slicers.png',
      url: '/settings',
      // Ticked but not saved, so the Open in slicer shot still lists them all.
      act: async (page) => {
        await page.getByRole('checkbox', { name: 'Bambu Studio' }).check()
        await page.getByRole('checkbox', { name: 'PrusaSlicer' }).check()
      },
      element: (page) => page.locator('#slicers'),
    },
    {
      file: 'guide/api-token-new.png',
      url: '/admin/api',
      height: 1000,
      act: (page) => click(page, 'New token'),
    },

    { file: 'admin/libraries.png', url: '/admin/libraries' },
    {
      file: 'admin/schedule.png',
      url: '/admin/libraries',
      height: 900,
      act: async (page) => {
        await click(page, /Manual only/)
        await see(page, 'Scan this library')
      },
    },
    { file: 'admin/health.png', url: '/admin/health', height: 900 },
    // Stops above the Updates card: update checks are off here, and on by default.
    { file: 'admin/settings.png', url: '/admin/settings', height: 940 },
    { file: 'admin/printers.png', url: '/admin/printers' },
    {
      file: 'admin/printers-add.png',
      url: '/admin/printers',
      act: async (page) => {
        await click(page, 'Add a printer')
        await page.getByLabel('Manufacturer').selectOption('Bambu Lab')
        await page.getByLabel('Model').selectOption('P1S')
        for (let more = 0; more < 5; more++) await click(page, 'One more')
        await see(page, 'Adds P1S 1 to P1S 6. Rename any of them later.')
      },
    },
    {
      file: 'admin/printers-connect.png',
      url: '/admin/printers',
      height: 980,
      act: (page) => click(page, 'Edit Workshop MK4S'),
    },
    {
      file: 'admin/printers-bambu.png',
      url: '/admin/printers',
      act: async (page) => {
        await page
          .getByRole('heading', { name: 'Bambu Cloud', exact: false })
          .first()
          .evaluate((element) => {
            element.scrollIntoView({ block: 'start' })
            window.scrollBy(0, -32)
          })
      },
    },
    {
      file: 'guide/maintenance.png',
      url: '/maintenance',
      height: 1000,
      act: async (page) => {
        await page.getByRole('button', { name: /^Clean and oil the X-axis linear rail/ }).click()
        // The dates count from the real one, so they would differ in every capture.
        await page.evaluate(() => {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            node.textContent = node
              .textContent!.replace(/^(Due since) .+( · Every week)$/, '$1 5 Nov$2')
              .replace(/^(Due since) .+( · Every month)$/, '$1 29 Nov$2')
              .replace(/^\d{1,2} \w{3,4} \d{4}$/, '29 Oct 2026')
          }
        })
      },
    },
    { file: 'admin/people.png', url: '/admin/people' },
    {
      file: 'admin/people-merge.png',
      url: '/admin/people',
      act: async (page) => {
        await page
          .getByRole('button', { name: /^Merge .* into someone else$/ })
          .first()
          .click()
        await page.getByRole('combobox', { name: /^Merge / }).click()
        await page.getByRole('option').first().click()
        await see(page, /This cannot be undone/)
      },
    },
    { file: 'admin/users.png', url: '/admin/users' },
    {
      file: 'admin/users-invite.png',
      url: '/admin/users',
      height: 900,
      act: async (page) => {
        await click(page, 'Invite someone')
        await click(page, 'Create link')
        await see(page, 'Unused invitations')
        // The token is random and the expiry counts from the real date.
        await page.evaluate(() => {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            node.textContent = node.textContent!.replace(/\/invite\/.+/, '/invite/f22O5bb_LzDOJH')
          }
          for (const line of Array.from(document.querySelectorAll('li p'))) {
            if (line.textContent!.includes('expires')) {
              line.textContent = 'Invited by Alex Morgan · expires 15 Dec'
            }
          }
        })
      },
    },
  ]
}

/** The model page's print history at the top of the window; the sidebar has a link of the same name. */
const historyToTop = (page: Page) =>
  page.getByRole('heading', { name: 'Print history', exact: true }).evaluate((element) => {
    element.scrollIntoView({ block: 'start' })
    window.scrollBy(0, -24)
  })

/**
 * Blink cameras beside Bambu prints. Taken last, once seedCameras has run. The
 * sample instance holds the Bambu and Blink monitors' leases, so nothing tries
 * to reach either service.
 */
export function cameraShots(models: Record<string, string>): Shot[] {
  const model = (name: string) => models[name] ?? `/models/missing-${name}`
  return [
    {
      file: 'admin/printers-blink.png',
      url: '/admin/printers',
      height: 1100,
      element: (page) => page.locator('#blink-cameras'),
      act: (page) => see(page, 'Printer cam'),
    },
    {
      file: 'admin/printers-agent.png',
      url: '/admin/printers',
      element: (page) => page.locator('#agent-setup'),
      act: async (page) => {
        const card = page.locator('#blink-cameras')
        await card.getByRole('button', { name: 'Reconnect' }).click()
        await card.getByRole('combobox', { name: 'Connection' }).selectOption('agent')
      },
    },
    {
      file: 'guide/dashboard-camera.png',
      url: '/',
      element: (page) => page.locator('section[aria-labelledby="printer-status-heading"]'),
      act: (page) => page.getByAltText('Camera picture of Workshop printer').waitFor(),
    },
    {
      file: 'guide/print-history-camera.png',
      url: model('Torus Knot Pendant'),
      height: 1000,
      act: async (page) => {
        await see(page, /7 camera pictures/)
        await historyToTop(page)
      },
    },
    {
      file: 'guide/log-print-camera.png',
      url: model('Cable Clips'),
      height: 1000,
      act: async (page) => {
        await click(page, 'Log a print')
        await see(page, /job’s name matches/)
        await historyToTop(page)
      },
    },
  ]
}

/** Taken once the sample library accepts changes: see allowChanges. */
export function combineShots(models: Record<string, string>): Shot[] {
  const url = models['Phone Stand'] ?? '/models/missing-Phone Stand'
  return [
    {
      file: 'guide/add-files.png',
      url,
      height: 600,
      act: async (page) => {
        await page.getByRole('link', { name: 'Add files' }).click()
        await see(page, 'Add files to Phone Stand')
      },
    },
    {
      file: 'guide/merge-models.png',
      url,
      act: async (page) => {
        await click(page, 'Merge')
        await page.getByLabel('Find a model to merge').fill('cable')
        await page.getByRole('checkbox', { name: 'Cable Clips' }).check()
        await see(page, 'Merge 1 model into this one')
      },
    },
  ]
}

/** The Shopify page, once seedShopify has run. */
export const SHOPIFY_SHOTS: Shot[] = [
  {
    file: 'admin/shopify.png',
    url: '/admin/shopify',
    height: 1150,
    act: (page) => see(page, 'Pet tag'),
  },
]
