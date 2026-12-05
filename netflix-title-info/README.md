# Netflix Title Info

**English** | [Tiếng Việt](README.vi.md)

A **Tampermonkey** / **Violentmonkey** userscript for [netflix.com](https://www.netflix.com/). It shows the runtime of the title you are looking at, and whether it is available in 4K, HDR, Dolby Vision, Dolby Atmos and 5.1 audio.

## Install

1. Install Tampermonkey or Violentmonkey in your browser.
2. Open this link and your userscript manager will show its install page:
   **https://raw.githubusercontent.com/loooveee/script/main/netflix-title-info/netflix-title-info.user.js**

Installed this way, the script updates automatically.

## Usage

1. Log in to Netflix and open a title: click it on the browse page (the address gets `?jbv=<id>`), or open `netflix.com/title/<id>` or `netflix.com/watch/<id>`.
2. A red **ℹ Info** button appears in the top-right corner, just below Netflix's menu bar.
3. Click it to open a table with:

| Field | Meaning |
|---|---|
| Title ID | The Netflix id of the title |
| Title, Year, Type | Name, latest year, and `Movie` or `Show` |
| Runtime | Length, for example `2h 8m` |
| 4K, HDR, Dolby Vision | Picture formats Netflix offers for the title |
| Atmos, 5.1 Audio | Sound formats Netflix offers for the title |
| Available, Playable | Whether the title is in your region's catalogue and can be played |

Click **ℹ Info** again, or the **✕**, to close the table.

## How it works

The script asks Netflix's own API for the same details the title pop-up uses (the `DetailModal` query), and reads the playback badges from the answer. Your browser sends your Netflix login with the request, so there is no cookie file to export.

## Notes

- **The formats are what Netflix offers for the title**, not what your plan or device can play. A title marked 4K still plays in HD on a plan without Ultra HD.
- **"Netflix returned empty data"** usually means you are logged out or the title is not in your region. If it happens on every title, Netflix has probably changed its query id; the full answer is printed in the browser console (F12).
- **The script only sends a request when you click ℹ Info.** It talks only to `web.prod.cloud.netflix.com`; your userscript manager may ask you to allow this the first time.
