# Test fixture: `@archon/provider-contract` at Archon v0.18.0

A copy of `packages/provider-contract/src` from
[coleam00/Archon](https://github.com/coleam00/Archon) at tag `v0.18.0`
(commit `92f03ef6db1817fd582d862fd78bbd1dafaacc3d`, plugin protocol `4`), without its tests,
scripts and fixtures. Nothing in the kept files was edited.

The tests use its `connectProvider` as a real protocol-4 host, to prove that the plugin,
which is built on protocol 5, serves an Archon 0.18.0. It is not part of the plugin: nothing
under `src/` imports it and it is not compiled into the executable.

MIT, © the Archon authors. See `LICENSE` in this folder.
