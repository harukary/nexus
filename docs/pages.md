# Pages

Pages shows HTML files from a Project, such as reports or mockups an agent wrote, inside Desktop and Mobile. It is a read-only preview. It starts no web server, opens no port and publishes nothing.

## Page folders

A Project shows pages only from folders the user adds. Every `index.html` in an added folder is a page, including files created later. The folder can be in any root of the Project, including a build output folder. Removing a folder removes only its registration; the files stay.

The Host looks up to 6 levels deep, in at most 500 folders, and lists at most 200 pages for each added folder. It skips dot folders, dependencies, build output below the added folder, sensitive paths and symbolic links. A page is named after its `<title>`, or after its folder when it has none.

When added folders are nested, a page belongs to the closest one. That folder is also the site root: `/style.css` means `style.css` in that folder, and a page cannot load a file outside it.

## Rendering and isolation

The Host returns one HTML document with its local stylesheets and images inlined. Clients render it with a strict Content Security Policy in a sandboxed frame or WebView, without credentials or access to the Nexus API.

- Scripts do not run.
- Nothing is requested from the network. External images, styles and fonts are not loaded.
- A click on a link never navigates the frame or WebView away. See [Links](#links).

Limits are 1 MB for the HTML and for each stylesheet, 5 MB for each image and 8 MB for all inlined files. The viewer says when scripts, external content or local files were left out.

## Links

The app handles a clicked link according to its address.

| Link | Result |
| --- | --- |
| `#section` | Moves within the page |
| `http://`, `https://`, `//host` | Opens in the system browser. Desktop refuses addresses that carry a user name or password |
| `nexus://page/<path>` | Opens that page. Without `?project=` it means the current page's Project, and without `&root=` the primary root |
| Relative, such as `../other/` or `/guide/index.html` | Opens that page. `/` is the closest added folder, and the link cannot leave it |
| Anything else | Not opened |

Pages opens only `index.html`. A link to a folder means its `index.html`; links to other files, including other `.html` files, are not opened, and the viewer says so. A `#section` or query on a link to another page is ignored.

## Where pages open

- The Pages tab lists the pages of all Projects, grouped by Project with the latest update first. Settings > Appearance can hide the tab on that device.
- Project > Files has a Pages view for that Project.
- A message can link a page with `[label](nexus://page/<path>)`. The path is relative to the Project root, for example `nexus://page/reports/weekly/index.html`, with spaces and other special characters percent-encoded. The link uses the Thread's Project and its primary root; `?project=<projectId>` and `&root=<rootId>` select others. The page must be in an added folder.

## API

| Route | Purpose |
| --- | --- |
| `GET /api/pages` | Pages of every Project |
| `GET /api/projects/:id/pages` | Page folders and pages of one Project |
| `GET /api/projects/:id/pages/content?rootId=&path=` | One rendered page and its source |
| `POST /api/projects/:id/page-folders` | Add a folder: `{ "rootId", "path" }` |
| `DELETE /api/projects/:id/page-folders?rootId=&path=` | Remove a folder's registration |

A Host that supports Pages reports the `pages` capability. Clients ask the user to update a Host without it.
