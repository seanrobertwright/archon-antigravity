# Vendored: `@archon/provider-contract`

This folder is a copy of `packages/provider-contract` from
[coleam00/Archon](https://github.com/coleam00/Archon), taken from the `v0.20.2` release tag at commit
`ab9e3062a45bc5dc77533fbad55538b1cc0ed251` (package version `0.20.2`, plugin protocol `8`).

Archon does not publish this package to npm yet. Its community-provider guide says to vendor
the contract package until the versioned SDK ships.

## What differs from upstream

Nothing in the kept files was edited. These were left out:

- every `*.test.ts` file
- `src/scripts/` (JSON Schema generator)
- `src/fixtures/` (the deterministic test provider)
- `src/plugin/fixtures/acp.ts`, `src/plugin/fixtures/provider.ts`,
  `src/plugin/fixtures/protocol-8-baseline.schema.json`
- `schema/` (generated JSON Schema)
- upstream `package.json` scripts, `devDependencies` and `peerDependencies`; the
  `package.json` here keeps only the name, version, exports and the `zod` dependency

`src/plugin/fixtures/streams.ts` is kept because `src/plugin/index.ts` exports it.

## Updating

Copy `packages/provider-contract/src` from the new upstream commit over `src/`, drop the
files listed above, update the commit and version here and in `package.json`, then run
`bun run check` in the repository root. If `PROVIDER_PLUGIN_PROTOCOL` changed, hosts on the
old protocol will refuse the plugin, so set `compatibility.archon` in `archon-plugin.json`
to match.

## License

MIT, © the Archon authors. See `LICENSE` in this folder.
