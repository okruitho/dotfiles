# dotfiles

Fish: version required > 4

## Compiler caches

- CMake uses ccache, normalizing paths under `$HOME` and `/fsx`.
- Rust uses sccache with incremental compilation disabled. `SCCACHE_BASEDIRS`
  covers `$HOME` and `/fsx/$USER`.
- `Cargofile` pins a newer upstream sccache revision for Rust path normalization;
  install it alongside the Brewfile packages. The Cargo binary takes precedence.
- Cache-key normalization does not remove every embedded absolute path: cached
  debug information and `env!("CARGO_MANIFEST_DIR")` can still name the first checkout.
