# Model metadata and model site imports

## Uploading a 3MF

Newly indexed 3MF files can supply a title, designer, description, license,
source-file creation/modification dates, and an embedded thumbnail. The worker
reads standard 3MF metadata and Bambu Studio's designer fields from the package's
main model part. It uses OPC thumbnail relationships, with common slicer thumbnail
paths as a fallback. Source-file dates are shown in notes; they are not the date
of upload to PrintBench or proof of publication on a website.

Metadata fills empty fields once. A scanner-generated model name may become the
embedded title; an explicitly edited model name keeps its name. Existing database
records, edits (including deliberately cleared fields), and sidecar metadata take
precedence. For a folder containing several 3MF files, the first live 3MF by
lexicographic relative path supplies metadata. Later files do not replace it.
Existing records are protected by the migration and are not automatically
backfilled. Re-upload into a new model to apply the new extraction behavior.

The source file is never modified. Missing, malformed, oversized, ZIP64, or
unsupported metadata falls back to the existing geometry analysis/rendering
pipeline. Selected ZIP entries have compressed/uncompressed size limits, and
embedded images have byte/pixel limits. Geometry entries are not decompressed by
the metadata reader.

A 3MF is not guaranteed to contain tags, a public model URL, or all the metadata
on its download page. Internal Bambu identifiers are retained by the parser but
are not guessed into public MakerWorld URLs. For a newly indexed project with a
MakerWorld `DesignModelId`, the worker makes bounded public metadata requests:
it resolves the internal identifier through Bambu Cloud's model mapping endpoint,
then checks that the public design has the same internal identifier before
adding its tags, description, creator, license and source link. No cookie or
remote model download is needed for this enrichment. Its sharpest usable embedded cover remains
preferred. If the source is unavailable, private, changed, or rate limited, the
local package's metadata is still imported and geometry processing continues.
Projects without this recognized identifier remain entirely local.

Model cards describe the printable file format, even when the selected artwork is
a WEBP or another image. Detail and shared pages default to the thumbnail and offer **Thumbnail** and
**3D model** controls when both previews exist. Embedded cover selection prefers
higher resolution artwork over small thumbnails and plate renders. Switching retains the loaded model and camera
while pausing rendering when the thumbnail is displayed.

## Importing a MakerWorld link

In **Account settings → MakerWorld**, choose **Connect MakerWorld** and enter
your Bambu account email and password. If prompted, enter the six-digit email
verification code or current authenticator code. This direct sign-in supports
Global accounts on `makerworld.com`; it is not an OAuth redirect and does not
support China-region accounts. Google/Apple-only accounts may need the fallback.

Passwords and verification codes are used only for the request to Bambu and are
never stored. Pending verification details are encrypted, scoped to the signed-in
PrintBench user, and expire after ten minutes. Successful tokens use the existing
encrypted per-user credential storage. **Check connection** asks Bambu whether
a stored token is accepted; outages and access challenges do not remove it or
claim it has expired. Only a successful check shows **Connected**.

The sign-in transport uses an exact endpoint allowlist, public DNS pinning, TLS,
bounded responses and timeouts, and no redirects. Requests identify PrintBench;
they do not impersonate Bambu Studio. Sign-in and verification share an eight
attempts per five minutes limit per PrintBench user, stored in Postgres so it
applies across web processes. A remote block pauses sign-in for five minutes.
There is no CAPTCHA bypass or automatic retry. The endpoints are undocumented
and may change without notice. Direct sign-in has been checked with a real
account; authenticated downloads still need a separate import check.

If direct sign-in is unavailable, open **Advanced: use a cookie instead**, then
**How to connect MakerWorld**. Choose Chrome/Edge or Firefox and copy the **Value**
of the cookie named **token** from MakerWorld's browser cookie panel. Paste it
into **MakerWorld token cookie** and choose **Save cookie**. A Cookie header
containing `token=...` also works. The guide links to illustrated browser
instructions. Saving a fallback cookie does not verify it; use **Check connection**.

This personal settings page is available from the navigation and account menu
to users who can upload. On **Upload**, choose **Save to library** and either
select local files/folders or paste a MakerWorld model-page URL into the same card.
A `#profileId-...` fragment selects that published print profile. Without a
fragment, the first published profile is imported. If Bambu Cloud returns an empty file
link, PrintBench checks the MakerWorld download endpoint for the same profile.

The worker fetches the model's title, creator, description, tags, license, source
link, artwork, and selected 3MF. Downloaded files go into a dedicated model folder
and are indexed through the normal scanner. Source links and metadata are written
to PrintBench sidecars when the library allows sidecar writes. Repeating the same
link in the same library follows the existing import; failed imports can be
retried. Files in an existing model are never overwritten by an import.

Sessions are per user, encrypted with PrintBench's existing secret-box mechanism,
and never returned to the browser after saving. Queue payloads contain only an
import ID. Removing the cookie or changing permissions takes effect before a
queued import starts. Session expiry, access refusals, rate limits, unsupported
responses, and storage/scan failures appear as controlled errors. There is no
browser challenge bypass or automatic cookie extraction.

MakerWorld does not provide a supported public API contract for these endpoints.
This provider uses Bambu Cloud endpoints and may need maintenance if their
response or authentication requirements change. Public metadata is available
without a session; resolving download links requires one. Network requests are
restricted to the API host and known download hosts, use HTTPS and public DNS
addresses, reject redirects, and do not forward the session to download hosts.
Model downloads are limited to 512 MiB per file, with at most 20 supported files
per import. Optional remote artwork is limited to 16 MiB and 16 megapixels;
embedded artwork remains limited to 4 MiB. Raster previews preserve source
resolution up to 2048 pixels without enlarging smaller images.

## Importing a Thingiverse link

On **Upload**, paste a MakerWorld or Thingiverse model-page URL into
the model-link field. **Save to library** is shared by local uploads and link
imports and cannot be changed while either is running. PrintBench detects the
provider from the URL and shows only that provider's connection help and settings
link; credentials are entered only in settings.

For Thingiverse, open **Account settings → Thingiverse** and save your own App
Token/access token. PrintBench does not use the Client ID or Client Secret and
does not perform an OAuth browser login or callback. [Thingiverse's developer documentation](https://www.thingiverse.com/developers)
explains creating an app and obtaining API access. The token field is masked;
after saving, only its saved status is displayed. **Remove API token** removes
the connection for your own PrintBench account.

Then paste a `https://www.thingiverse.com/thing:…` model URL on **Upload**.
The form follows background import progress and links to the indexed model when complete. Imports
bring in the title, creator, description, tags, license, cover, source link, and
supported STL/3MF/OBJ/PLY files. Original filenames are preserved with a source
file ID prefix to avoid collisions.

Thingiverse uses its documented authenticated API. Requests
are restricted to each provider's API and documented download/image hosts;
credentials are never forwarded to CDN hosts. Removing one provider's credentials
preserves the other connection.

A local Thingiverse file cannot be identified from its filename
alone. Generic embedded 3MF metadata still imports, but website metadata requires
a model-page link. This importer does not guess a source or search by filename.

## Printables links

PrintBench cannot import from Printables. Its website only gives out download
links after a Cloudflare Turnstile check in a browser, even for public, free
models, and the worker has no browser to pass it with. PrintBench does not try to
get around that check. A Printables link is refused with a message saying to
download the model there and upload it instead, and imports queued by an earlier
version fail with the same message.

Models imported before this keep their files, details and source link, and Library
health still uses Printables links to find duplicates.

## Browser clipper

The [PrintBench GitHub releases](https://github.com/PrintBench/printbench/releases)
include the clipper for desktop Chrome, Edge, and Firefox. Update your PrintBench
installation to the corresponding release before connecting the extension.

- **Chrome or Edge:** Extract `printbench-clipper-chrome-edge.zip`. Open
  `chrome://extensions` or `edge://extensions`, enable **Developer mode**, then
  choose **Load unpacked** and select the extracted folder containing
  `manifest.json`. To upgrade, replace the files in that same folder and use
  **Reload** on the extension card.
- **Firefox 140 or newer:** Download the signed
  `printbench-clipper-firefox.xpi`. In `about:addons`, open the gear menu and
  choose **Install Add-on From File**. Use the same steps with the new XPI to
  upgrade.

In PrintBench, open **Account settings → Browser clipper** and generate a token
named for your browser profile. Open the extension’s **Settings**, enter the
installation address (for example, `http://localhost:8080`) and paste the token.
Approve browser access to that host. Use HTTPS for remote installations. Plain
HTTP is supported on `localhost`, `127.0.0.1`, and `[::1]`.

On a supported model page, open the toolbar popup, choose the destination library,
and select **Send to PrintBench**. You can move on to the next model straight away:
**Recent imports** in the popup lists the last ten models sent from this browser
with their status. Finished ones have **Open model**; failed ones say why and have
**Send again**.
MakerWorld and Thingiverse use the provider connections already saved in
PrintBench. If a library is missing, ask an administrator whether writes, storage,
and scanning are configured for it.

### Clipper privacy and connection tokens

The extension reads the active tab’s URL and title when you open the toolbar popup. It
sends the canonical model URL and selected library to your configured PrintBench
server when you choose **Send to PrintBench**. It sends the connection token to
that same server for authentication and stores the token locally in the browser
profile. The last ten model URLs and page titles you sent are kept there too, for
**Recent imports**; titles are never sent anywhere. It does not collect telemetry, read provider cookies, or send data to a
PrintBench-operated service.

Tokens expire after 90 days. Generate a new token and reconnect when needed.
**Disconnect** removes the connection and recent imports from this browser. **Revoke** in PrintBench
Account settings invalidates the token immediately across browsers. PrintBench
portable backups exclude clipper tokens, so reconnect after restoring one.

## Verification

Run the required lint, TypeScript, and complete database-backed test suite from
CONTRIBUTING.md. New tests cover bounded archive/image parsing, metadata authority
and persistence, provider/network failures, credential and action boundaries,
download staging, retries, and duplicate delivery.

With the web and worker running, `npx tsx scripts/verify-model-imports.mts` exercises
a real resumable upload and its metadata, thumbnail, search, and sidecar results.
The synthetic fixture is created at runtime. It does not require a MakerWorld
session and does not prove authenticated MakerWorld downloads; check one owned
session import through the browser before deploying that provider.
