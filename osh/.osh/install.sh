#!/usr/bin/env bash
set -euo pipefail

install_cargo() {
    cd $DOTFILES_DIR

    while read tool; do
        echo "🐬 Installing $tool"
        local result=$(cargo install $tool)
        local exit_code=$?

        if [ $exit_code -ne 0 ]; then
            echo "❌ Error installing cargo tool $tool: $result"
        fi
    done <Cargofile
}

install_packages() {
    cd "$DOTFILES_DIR"

    git submodule update --init --recursive

    set +e

    install_cargo

    set +e
    echo "🐬 Installing $(cat Brewfile)"
    local brew_result=$(brew bundle)
    local brew_exit_code=$?

    set -e

    local uv_tools=($(cat Uvfile))

    set +e

    for tool in $uv_tools; do
        echo "🐬 Installing $tool"
        local uv_result=$(uv tool install -q $tool)
        local uv_exit_code=$?

        if [ $uv_exit_code -ne 0 ]; then
            echo "❌ Error installing uv tool $tool: $uv_result"
        fi
    done

    set -e

    if [ $brew_exit_code -ne 0 ]; then
        echo "❌ Error installing brew packages: $brew_result"
    fi

    if [ $uv_exit_code -eq 0 ] && [ $brew_exit_code -eq 0 ]; then
        echo "✅ All packages installed/updated successfully!"
    else
        echo "⚠️ Some packages failed to install. Check the output above."
    fi
}
