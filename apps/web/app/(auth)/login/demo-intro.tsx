import { ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'

/**
 * Tells a demo visitor what signing in gets them, and where to go afterwards.
 *
 * Every item is a claim about what demo mode allows. The refusals live in
 * DEMO_DENIED (packages/core policy) and the assertDemoAllows() and
 * isDemoMode() checks in the actions, so a change there may need one here.
 */
export function DemoIntro() {
  return (
    <section
      aria-labelledby="demo-intro"
      className="mt-8 border-t border-[var(--color-border)] pt-6 text-sm"
    >
      <h2 id="demo-intro" className="font-medium">
        What you can try, with nothing to install
      </h2>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-[var(--color-ink-muted)]">
        <li>Search the library and view models in 3D</li>
        <li>Upload your own files, then tag them and add them to collections</li>
        <li>Log prints, plan the print queue and track filament</li>
        <li>List your printers, choosing from hundreds of models</li>
      </ul>
      <p className="mt-3 text-[var(--color-ink-muted)]">
        Connecting printers, importing from other sites, share links, user accounts and backups are
        turned off here. You get them all when you run your own.
      </p>
      <Button asChild variant="secondary" className="mt-4 w-full">
        <a href="https://docs.printbench.app/getting-started/" target="_blank" rel="noreferrer">
          Set up your own PrintBench
          <ArrowRight aria-hidden />
        </a>
      </Button>
    </section>
  )
}
