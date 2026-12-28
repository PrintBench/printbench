# Printer catalogue

The Printers screen offers manufacturers and models from a list bundled with PrintBench. It is built
from [PrintBench's copy](https://github.com/PrintBench/open-3d-printer-database) of the Open 3D
Printer Database by [swordlab](https://github.com/swordlab/open-3d-printer-database).

The list is a convenience. A printer needs only a name, and a make or model that is not listed can be
typed in.

## How it is used

`packages/printer-catalog/src/printers.json` holds one line per printer: manufacturer, model,
technology and, where known, build volume. At a few hundred short rows it is imported directly by
the form, so unlike the [filament catalogue](filament-catalog.md) it has no database tables and no
import job. Nothing is fetched while PrintBench runs.

A printer someone adds stores the manufacturer and model as text (`print_hosts.manufacturer` and
`model`). The build volume is looked up by those names when it is shown. A refresh that renames or
drops a model therefore never changes anybody's printers.

## Maintenance schedules

`packages/printer-catalog/src/maintenance.json` holds the makers' recommended upkeep, for the
printers the database has a schedule for (Bambu Lab so far). It is imported from
`@pb/printer-catalog/maintenance`, and only on the server: it is several times the size of the list
of printers.

`packages/core/src/services/maintenance-schedule.ts` decides what is due. A task is counted from the
last time it was recorded, or from `print_hosts.maintenance_since` if it never has been. The first
interval that applies and runs out makes it due. Where the maker gives a range, that is the near end.

- **Days, weeks and months** need nothing but the date.
- **Spools and print hours** are counted from the prints logged on that printer. A spool is 1 kg.
- **Conditions on filament** look at the materials of those prints. Abrasive, volatile and
  high-temperature ones are recognised by name.
- **Conditions on hours a day** use an average over the last 30 days. "Production" is taken to be 16
  hours a day; the makers give no figure.
- **Filament cuts** are not recorded anywhere, so they are shown and never counted. A task for every
  single print is shown under "When needed": as a reminder it would never go away.

What people record is stored against the task's `id`, so ids must stay the same in the database
repository. A refresh stops on an interval or condition it does not understand.

## Refreshing it

```bash
npm run printers:update                                       # the main branch, from GitHub
npm run printers:update -- --from ../open-3d-printer-database # a local clone, with no uncommitted changes
```

The script prints what was added and removed, and records the source commit in the file. Commit the
result through a PR as usual.

To add or correct a printer, change it in the database repository and refresh. A printer that has
only a file under `printers/` is picked up even when `catalog.json` has not been rebuilt.

## What is cleaned up

The source names some things in more than one way, so `packages/printer-catalog/src/normalise.ts`:

- works out the model from `full_name`, because `model` is sometimes empty (K1C) or shared by a
  whole range ("HALOT");
- merges manufacturers spelled several ways, or recorded as a product line ("Creality K1");
- drops duplicates that differ only in spacing, punctuation or capitals;
- corrects a few resin printers recorded as FDM.

Prices, power use and temperatures are not imported, because nothing uses them.

## Licence

The data is licensed CC BY 4.0, which asks for credit and a note of changes. The licence is beside
the data as `packages/printer-catalog/LICENSE-DATA`, and the form credits the source.
