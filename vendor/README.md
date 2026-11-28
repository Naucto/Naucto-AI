# Shared engine dependency

This archive is the Node distribution of `@naucto/engine` built from Frontend commit
`6d0d03251c46` on `NCTO-320-naucto-ai`.
Its manifest records the full source revision; npm's lockfile verifies archive integrity.

To update, run `npm run docs:build` (the package carries the Lua reference) then
`npm run pack:node -w packages/engine` in the committed Frontend checkout,
replace the archive here, then run `npm install ./vendor/<archive>`.
The build script lives in `Frontend/packages/engine/scripts/pack-node.mjs`.
Do not edit bundled code: change the engine source and rebuild.
