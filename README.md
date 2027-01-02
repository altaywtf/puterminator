<p align="center">
  <img src=".github/readme/banner.webp" width="100%" alt="" />
</p>

<h1 align="center">puterminator</h1>

<p align="center">
  Chat with your put.io library and clean it up.
  <br />
  <a href="https://puterminator.com"><b>Open puterminator</b></a> · <a href="#run-locally">Run the demo</a> · <a href="https://puterminator.com/privacy">Privacy</a>
</p>

<p align="center">
  <img src=".github/readme/audit.png" width="49%" alt="A library scored 55 out of 100" />
  <img src=".github/readme/cleanup.png" width="49%" alt="A cleanup plan shown as a diff" />
</p>

Try **“Clean up my downloads.”** Review the plan to see which files puterminator
will rename, move or send to the trash. You can approve a single cleanup or
schedule a recurring one.

| Task | Try asking |
| --- | --- |
| Find a file | Find the files named “pilot”. |
| Play a video | Play the first episode. |
| Download a file | Give me a download link for this file. |
| Translate subtitles | Translate these subtitles into Turkish. |

## Run locally

The demo uses a sample library and simulated replies. You don’t need a put.io
account or API keys. Use the Node version in [.node-version](.node-version).

```sh
pnpm install --frozen-lockfile
pnpm dev:fake
```

Open the local URL printed in the terminal.

[Use real APIs or deploy](CONTRIBUTING.md) · [Architecture](docs/architecture.md) · [MIT](LICENSE)
