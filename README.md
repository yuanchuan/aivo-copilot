# aivo-copilot

An [aivo](https://github.com/yuanchuan/aivo) plugin that runs the
[GitHub Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli)
(**`copilot`**) on aivo-managed keys, models, and endpoints.

## Install

```sh
aivo plugins install github:yuanchuan/aivo-copilot
```

Needs the `copilot` binary (`npm install -g @github/copilot`) — aivo offers to
install it for you if it's missing.

## Usage

```
aivo copilot                       # launch copilot on your active aivo key
aivo copilot -k <id> -m <model>    # pick a key and model
aivo copilot -p "explain this bug" # one-shot (copilot's headless mode)
```

## License

MIT
