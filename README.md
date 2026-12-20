<p align="center">
  <img src=".github/readme/banner.png" width="100%" alt="" />
</p>

<h1 align="center">puterminator</h1>

<p align="center">
  Chat with your put.io library and clean it up.
  <br />
  <a href="https://puterminator.com"><b>puterminator.com</b></a> · <a href="https://puterminator.com/privacy">privacy</a> · <a href="LICENSE">MIT</a>
</p>

<p align="center">
  <img src=".github/readme/audit.png" width="49%" alt="A library scored 55 out of 100" />
  <img src=".github/readme/cleanup.png" width="49%" alt="A cleanup plan shown as a diff" />
</p>

Try **clean up my downloads**. Review which files puterminator proposes to
rename, move or send to the trash. Apply the plan when you're ready.
You can also approve a recurring cleanup.

| Task | Try asking |
| --- | --- |
| Find a file | Find the files named “pilot”. |
| Play a video | Play the first episode. |
| Download a file | Give me a download link for this file. |
| Translate subtitles | Translate these subtitles into Turkish. |

## Run locally

Use the Node version in `.node-version`. The demo uses a sample library and needs no credentials.

```sh
pnpm install --frozen-lockfile
pnpm dev:fake
```

Open the local URL printed in the terminal.

[Use real APIs or deploy](CONTRIBUTING.md) · [Architecture](docs/architecture.md)
