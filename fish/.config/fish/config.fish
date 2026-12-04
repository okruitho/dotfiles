# Check Fish version
if test (printf '%s\n' $FISH_VERSION "4.2.1" | sort -V | head -n1) != "4.2.1"
    echo "Warning: Fish shell version $FISH_VERSION is below 4.2.1"
end

function _add_to_path_if_exists
    if test -d "$argv[1]"
        set -gx PATH $PATH $argv[1]
        return 0
    end

    return 1
end

function _source_if_exists
    if test -f "$argv[1]"
        source "$argv[1]"
    end
end

function _eval_if_exists
    if type -q "$argv[1]"
        eval ("$argv[1]" $argv[2..-1])
    end
end

_add_to_path_if_exists /usr/local/go/bin
_add_to_path_if_exists "$HOME/go/bin"
# Prepend so uv-managed python wins over system/Homebrew python
test -d "$HOME/.local/bin"; and set -gx PATH "$HOME/.local/bin" $PATH
_add_to_path_if_exists "$HOME/bin"
_add_to_path_if_exists "$HOME/.toolbox/bin"
_add_to_path_if_exists "$HOME/.cargo/bin"
_add_to_path_if_exists "/Users/okruitho/emsdk"
_add_to_path_if_exists "/Users/okruitho/emsdk/upstream/emscripten"
_add_to_path_if_exists "/opt/podman/bin/"

# _source_if_exists ~/.env

# fnm
if _add_to_path_if_exists "$HOME/.local/share/fnm"
    eval (fnm env)
end

_source_if_exists "$HOME/.cargo/env.fish"

# Add laravel bins
if _add_to_path_if_exists "/home/alpha/.config/herd-lite/bin"
    export PHP_INI_SCAN_DIR="/home/alpha/.config/herd-lite/bin:$PHP_INI_SCAN_DIR"
end

if test -f /proc/sys/fs/binfmt_misc/WSLInterop
    set -gx BROWSER '/mnt/c/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe'
end

set fish_greeting ""

# /home/linuxbrew/.linuxbrew/bin/brew shellenv | source
function _setup_brew
    set --global --export HOMEBREW_PREFIX "/home/linuxbrew/.linuxbrew"

    set --global --export HOMEBREW_CELLAR "/home/linuxbrew/.linuxbrew/Cellar"

    set --global --export HOMEBREW_REPOSITORY "/home/linuxbrew/.linuxbrew/Homebrew"

    fish_add_path --global --append --path "/home/linuxbrew/.linuxbrew/bin" "/home/linuxbrew/.linuxbrew/sbin"

    if test -n "$MANPATH[1]"
        set --global --export MANPATH '' $MANPATH
    end

    if not contains "/home/linuxbrew/.linuxbrew/share/info" $INFOPATH
        set --global --export INFOPATH "/home/linuxbrew/.linuxbrew/share/info" $INFOPATH
    end

    if test -d (brew --prefix)"/share/fish/completions"
        set -p fish_complete_path (brew --prefix)/share/fish/completions
    end

    if test -d (brew --prefix)"/share/fish/vendor_completions.d"
        set -p fish_complete_path (brew --prefix)/share/fish/vendor_completions.d
    end
end

_setup_brew

if status is-interactive
    zoxide init fish --cmd cd | source
    oh-my-posh init fish --config ~/.config/oh-my-posh/theme.omp.json | source
    atuin init fish | source
end

function fish_user_key_bindings
    bind \cr 'commandline -r -- $history[1]'
end

if type -q ccache
    # macOS defaults to ~/Library/Preferences; use the stowed config everywhere
    set -gx CCACHE_CONFIGPATH "$HOME/.config/ccache/ccache.conf"
    set -gx CMAKE_C_COMPILER_LAUNCHER ccache
    set -gx CMAKE_CXX_COMPILER_LAUNCHER ccache
end

export EDITOR="nvim"
# The following snippet is meant to be used like this in your fish config:
#
# if status is-interactive
#     # Configure auto-attach/exit to your likings (default is off).
#     # set ZELLIJ_AUTO_ATTACH true
#     # set ZELLIJ_AUTO_EXIT true
#     eval (zellij setup --generate-auto-start fish | string collect)
# end
if status is-interactive; and not set -q ZELLIJ
    if test "$ZELLIJ_AUTO_ATTACH" = true
        zellij attach -c
    else
        zellij
    end

    if test "$ZELLIJ_AUTO_EXIT" = true
        kill $fish_pid
    end
end

if type -q sccache
    set -gx RUSTC_WRAPPER (command -s sccache)
    set -gx SCCACHE_BASEDIRS "$HOME:/fsx/$USER"
    # Incremental rustc compilations cannot be cached by sccache.
    set -gx CARGO_INCREMENTAL 0
end
alias e="$EDITOR"

set CARGO_FEATURE_chrono
set CARGO_FEATURE_r2d2
set CARGO_FEATURE_uuid
set CARGO_FEATURE_rust_decimal

function set_duckdb_target 
    set -gx DUCKDB_LIB_DIR $argv[1]/build/reldebug/src/
    set -gx DUCKDB_INCLUDE_DIR $argv[1]/src/include
end

# Added by AIM CLI
set -gx PATH "$HOME/.aim/mcp-servers" $PATH
