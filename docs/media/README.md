# README visuals

The three app pictures in `app/` (light and dark) show the Mac app's menu-bar panel over a Chrome window, one request card and the Allowed tab. They are the app's own views drawn by `app/Tools/Render.swift` from its sample data (example.test sites, no real account), rendered at three times scale on a transparent backdrop; the desktop around the panel (menu bar, Chrome window, notes page) is a composed illustration, not a screen capture. The same pictures are on abcastor.com/works/gaddi/.

The logo is the shipping Chrome-extension icon. The approval picture renders the shipping approval card (`ApprovalTile`, `app/Sources/NowTab.swift`) offscreen from a synthetic request and a synthetic page capture, in the app's light appearance. Nothing is shown on screen and no broker, key or browser is used, so it can be regenerated anywhere with Xcode:

```sh
bash docs/media/render.sh approval
```

The browser screenshot and GIF run `demo.py` through the installed Gaddi CLI against the committed `demo.html`. On a Mac with a running Gaddi installation, Xcode, Python 3, [VHS](https://github.com/charmbracelet/vhs) and its dependencies:

```sh
bash docs/media/render.sh demo
```

The demo opens and closes its own background demo tabs and cancels the held action. A new hold can bring the native approval window forward. Nothing is approved, sent or installed. Review the rendered files before committing them. Browser and UI rendering can vary with Chrome, macOS, fonts and display scale; the card's "decide by" time follows the renderer's time zone.

The README uses a separate outlined Literata title and a native text introduction. `readme-header.svg` contains the browser logo and standard signature badge. It adapts to light and dark backgrounds and stops under reduced motion. The two `signature-badge-*.svg` files are exact copies of the identity master's transparent logo/castor.svg; the header generator embeds their paths and attributes unchanged.

Regenerate the header and theme-specific marks with `python3 docs/build_readme_header.py`. Regenerate the title with `python3 docs/build_readme_title.py Gaddi --output docs/media/gaddi-title.svg`, using Python with `fonttools[woff]` and [HarfBuzz](https://harfbuzz.github.io/)'s `hb-shape`. The bundled Literata font and its license are in `docs/fonts/`. Older lockups remain standalone assets.
