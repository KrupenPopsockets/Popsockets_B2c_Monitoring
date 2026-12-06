# PopPulse logo

The master logo files. The dashboard uses copies in `src/dashboard/public/`.

| File | Use it on | Notes |
| --- | --- | --- |
| `POPPULSE-logo-light.svg` | Light backgrounds | Dark lettering. Dashboard: `logo-light.svg` |
| `POPPULSE-logo-dark.svg` | Dark backgrounds | Light lettering. Dashboard: `logo-dark.svg` |
| `POPPULSE-logo-light-600px.png`, `POPPULSE-logo-dark-600px.png` | Email, Teams, slides | 600 × 123 px |
| `POPPULSE-logo-light-3000px.png`, `POPPULSE-logo-dark-3000px.png` | Print, large screens | 3000 × 613 px |
| `POPPULSE-icon.svg` | Browser tab icon, app icon | The "O" mark only. Turns light in a dark browser theme. Dashboard: `favicon.svg` |
| `POPPULSE-icon-64px.png` | Where SVG icons are not supported | Dark mark on transparent. Dashboard: `favicon.png` |

Prefer the SVGs on web pages: they stay sharp at any size.

## On a web page

Follows the visitor's system setting:

```html
<picture>
  <source srcset="/POPPULSE-logo-dark.svg" media="(prefers-color-scheme: dark)">
  <img src="/POPPULSE-logo-light.svg" alt="PopPulse" height="40">
</picture>
```

Follows the page's own light/dark toggle (the dashboard does this with `data-theme` on `<html>`, see `src/dashboard/public/app.css`):

```html
<img class="logo logo--light" src="/POPPULSE-logo-light.svg" alt="PopPulse" height="40">
<img class="logo logo--dark" src="/POPPULSE-logo-dark.svg" alt="" aria-hidden="true" height="40">

<style>
  .logo--dark { display: none; }
  html.dark .logo--light { display: none; }
  html.dark .logo--dark { display: inline; }
</style>
```
