<p align="center">
  <img src="screenshots/logo.svg" width="112" alt="PrintBench logo">
</p>

<h1 align="center">PrintBench</h1>

<p align="center">
  Your 3D printing workspace.<br>
  A self-hosted library for the STL, 3MF, OBJ and PLY files you already have.
</p>

<p align="center">
  <a href="https://github.com/PrintBench/printbench/releases/latest"><img src="https://img.shields.io/github/v/release/PrintBench/printbench?label=version&style=flat-square"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square"></a>
  <img src="https://img.shields.io/badge/runs_on-Docker-2496ED?style=flat-square&logo=docker&logoColor=white">
  <img src="https://img.shields.io/badge/needs-Postgres_only-336791?style=flat-square&logo=postgresql&logoColor=white">
</p>

<p align="center">
  <a href="https://discord.gg/6xwqYj4Rh"><img src="https://img.shields.io/badge/Join_the_PrintBench_Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Join the PrintBench Discord"></a>
</p>

<p align="center">
<a href="https://www.producthunt.com/products/printbench?embed=true&amp;utm_source=badge-featured&amp;utm_medium=badge&amp;utm_campaign=badge-printbench" target="_blank" rel="noopener noreferrer"><img alt="PrintBench - Turn your 3D print folders into a searchable library | Product Hunt" width="250" height="54" src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1370182&amp;theme=neutral&amp;t=1797623341582"></a>
</p>

<p align="center">
  <img src="screenshots/models.png" alt="The PrintBench model library" width="860">
</p>

Point PrintBench at a folder of print files and it turns them into a searchable, visual library: thumbnails, 3D previews, tags, creators, collections, print history and a print queue. Existing libraries are read-only by default. Managed libraries can opt into file changes.

Postgres is the **only** thing it needs. No Redis, no message broker, no Elasticsearch, and no native 3D toolchain to install.

See the [PrintBench roadmap](https://printbench.app/roadmap/) for planned, in-progress and shipped work.

## Features

- **Finds your models for you.** Folders become models, with thumbnails rendered for STL, 3MF, OBJ and PLY. Even a 6 GB STL renders without trouble.
- **Fast search that forgives typos.** Filter by tag, creator, licence, format or "never printed". Searches are plain URLs you can bookmark and share.
- **Preview each part in 3D.** Select a thumbnail to open that file in the browser, or browse project images and print photos in the same gallery.
- **Organise your way** with tags (and tag merge), creators, nested collections and a private Liked list.
- **Know your filament stock.** Manage individual spools, weigh remaining filament, and track multi-spool print consumption and costs.
- **Keep a print log.** Record printer, material, settings, rating and notes, and see a success rate per model.
- **A print queue for the household.** Paste a list of things people asked for, one per line, and PrintBench links the ones it recognises.
- **Hand files to your slicer.** Open in Bambu Studio, Creality Print, OrcaSlicer, PrusaSlicer, Cura or Lychee, and send sliced files to OctoPrint, Moonraker or PrusaLink printers.
- **List every printer you own.** Pick from over 300 models or add your own, connected or not, then queue work for them and see what each has printed.
- **Follow a Bambu print.** Opt in to Bambu Cloud monitoring in Manage → Printers to see job progress on the Dashboard (beta).
- **Import from model sites.** Paste a MakerWorld or Thingiverse link, or drop in a 3MF and let its embedded details fill in the blanks.
- **Send a model from your browser.** The [PrintBench browser clipper](docs/model-imports.md#browser-clipper) imports the current model page into a library you choose.
- **Share one model by link**, or invite people as viewers, members or admins.
- **Automate it.** A REST API with scoped personal access tokens and signed webhooks, described by a published [OpenAPI document](docs/api/openapi.json).
- **Local disk, NAS or S3.** Existing libraries are mounted read-only. Uploads are resumable and ZIPs are extracted for you.
- **Safe by design.** An unmounted NAS never looks like a mass deletion, and your metadata is written next to each model so the database can be rebuilt from disk.

<p align="center">
  <img src="screenshots/model-viewer.png" alt="Previewing a model in 3D" width="425">
  <img src="screenshots/search.png" alt="Searching and filtering" width="425">
</p>
<p align="center">
  <img src="screenshots/print-queue.png" alt="The print queue" width="425">
  <img src="screenshots/print-history.png" alt="Print history" width="425">
</p>

## Quick start

With Docker and Compose installed, download [compose.yaml](https://github.com/PrintBench/printbench/releases/latest/download/compose.yaml) into an empty folder. Open a terminal in that folder and run this command.

```bash
docker compose up -d
```

Open <http://localhost:8080>, create your admin account, then create a library for uploads and drop in your first model. Docker pulls the images and PrintBench generates and stores the credentials on first startup.

To index an existing folder, build from source, or host on a domain with Coolify, see the [deployment guide](docs/deployment.md).

## Documentation

Everything else lives in the docs at **[docs.printbench.app](https://docs.printbench.app)**.

|                                                                 |                                                                      |
| --------------------------------------------------------------- | -------------------------------------------------------------------- |
| [Getting started](https://docs.printbench.app/getting-started/) | Install, first run and a tour of the app                             |
| [User guide](https://docs.printbench.app/guide/)                | Search, models, uploads, imports, print history, slicers and sharing |
| [Administration](https://docs.printbench.app/admin/)            | Libraries, users and roles, printers, library health                 |
| [Deployment](https://docs.printbench.app/deploy/)               | Docker Compose, Coolify, NAS, S3, backups, upgrades, troubleshooting |
| [How it works](https://docs.printbench.app/concepts/)           | Architecture, grouping, sidecars, search and the safety guards       |
| [Reference](https://docs.printbench.app/reference/)             | Environment variables, roles, file formats, commands                 |
| [REST API](https://docs.printbench.app/api/)                    | Tokens, endpoints, uploads, webhooks and error codes                 |

## Getting help

See [SUPPORT.md](SUPPORT.md) for setup questions, bug reports and private reporting routes.

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers local development setup, the checks CI runs and the handful of rules worth knowing before changing things.

Run `npm run test:unit` for checks without Postgres. The full `npm test` suite and `npm run check` require `DATABASE_URL` and a running, migrated development database; they fail at startup if the variable is missing.

To run from source:

```bash
npm ci
cp .env.example .env
npm run db:up        # Postgres 18 on port 5433
npm run db:migrate
npm run dev          # web on :3000, worker alongside
```

Security vulnerabilities go through [SECURITY.md](SECURITY.md), privately, rather than the issue tracker.

## License

[GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`), © 2026 Owl Media.

You can use, study, modify and share PrintBench. If you distribute a modified version, or run one
for other people over a network, you must make its source available under the same license.

PrintBench was MIT-licensed up to and including v0.12.0. Those releases remain available under MIT;
the original notice is kept in [LICENSES/MIT.txt](LICENSES/MIT.txt) and still covers code written
before the change.
