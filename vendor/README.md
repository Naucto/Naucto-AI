# Shared engine dependency

The archive contains the Node modules, Lua reference and WebGL preview bundle from
[`@naucto/engine`](https://github.com/Naucto/Frontend/tree/57158da930216577d3ec57f0c54540046a1353f7/packages/engine).
Its manifest records the full Frontend revision. npm verifies the archive against the lockfile.

To reproduce the archive, run these commands in a clean Frontend checkout.

```sh
git checkout 57158da930216577d3ec57f0c54540046a1353f7
git submodule update --init docs
npm ci
npm run docs:build
npm run pack:node -w packages/engine
```

For engine changes, edit the source in Frontend, commit and build again. Copy the resulting
archive from `packages/engine` here and run `npm install ./vendor/<archive>` in Naucto-AI.
Remove the previous archive. Builds with local edits to tracked engine sources or scripts
include a separate patch digest and a `.local` suffix for development.
