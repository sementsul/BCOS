# The site of the network

`site/` holds the mini site of BCOS. It is a static site, three files and a
stylesheet, with no build step and no dependency.

| File | What it is |
|---|---|
| `index.html` | The overview of the network: how a transaction travels, the base image, the contracts, the contract interface and the bridge |
| `rpc.html` | The RPC endpoints, the section where endpoints are added |
| `style.css` | The stylesheet |

## Publishing

The site is published by the workflow `.github/workflows/pages.yml`, which
uploads `site/` on every push to `main` that touches it. GitHub Pages has to
be pointed at that workflow once, in the settings of the repository:

    Settings -> Pages -> Build and deployment -> Source: GitHub Actions

## Adding an endpoint

The endpoints live in `site/rpc.html`, one table row per address: the
network, the chain ID, the address and a note on what the endpoint serves.
The same list is kept in `docs/launch-parameters.md` next to the addresses of
the contracts, so that an operator finds both in one place.

A new row looks like this:

```html
<tr>
  <td>BCOS</td>
  <td><code>0x8086</code> (32902)</td>
  <td><code>https://your-endpoint.example</code></td>
  <td>What it serves.</td>
</tr>
```
