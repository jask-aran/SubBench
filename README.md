# SubBench

### [subbench.jask-aran.com](https://subbench.jask-aran.com)

What is a Claude or ChatGPT subscription worth at API prices? SubBench compares the tokens
your coding agent uses with how far your plan's limit moves. The site shows the median of
everyone who shares.

## Add yours

Linux, macOS or WSL, signed in to Claude Code or Codex:

```bash
curl -fsSL https://github.com/jask-aran/SubBench/releases/latest/download/install.sh | sh
```

It runs in the background and uses about 8 MB of memory. Install it on each machine that you
use: machines on one account count together.

```bash
subbench status       # what your plans are worth, and is it running
subbench doctor       # what is wrong, when it is not
subbench share        # exactly what is shared
subbench share off    # stop, and delete it from the site
```

## Privacy

It shares, per week, the dollars that each plan delivered and the percentage of each model,
with a hash of your account id. It never sends prompts, code, names or emails.
[Details](docs/how-it-works.md#privacy)

## More

[How it works](docs/how-it-works.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md) · [Licence](LICENSE)
