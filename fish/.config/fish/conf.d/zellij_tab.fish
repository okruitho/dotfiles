# Name the zellij tab from its panes: running commands (π for pi) plus their cwds.
set -g __zellij_tab_file (status filename)

function __zellij_auto_tab_name
    set -q ZELLIJ_PANE_ID; or return
    set -l out (zellij action list-panes --json --all 2>/dev/null | jq -r --argjson me $ZELLIJ_PANE_ID '
      def cmdname: (split(" ")[0] | split("/") | last | ltrimstr("-")) as $c
        | if ($c | IN("fish", "bash", "zsh", "sh", "")) then empty elif $c == "pi" then "π" else $c end;
      def uniq: reduce .[] as $x ([]; if index([$x]) then . else . + [$x] end);
      map(select(.is_plugin|not)) as $t
      | ($t[] | select(.id==$me) | .tab_id) as $tab
      | [$t[] | select(.tab_id==$tab and (.is_floating|not))] as $p
      | ([$p[] | .pane_command // "" | cmdname] | uniq) as $cmds
      | ($p | map(.pane_cwd | if . == env.HOME then "~" else split("/")|last end) | uniq) as $dirs
      | ([($cmds | join(" ")), ($dirs | join(" | "))] | map(select(. != "")) | join(" "))
      | "\($tab)\t\(.)"')
    test -n "$out"; or return
    set -l parts (string split \t -- $out)
    zellij action rename-tab --tab-id $parts[1] "$parts[2]" >/dev/null 2>&1
end

function __zellij_auto_tab_name_prompt --on-event fish_prompt --on-variable PWD
    __zellij_auto_tab_name
end

# Only show a command in the title once it has run for 5 seconds.
function __zellij_auto_tab_name_preexec --on-event fish_preexec
    set -q ZELLIJ_PANE_ID; or return
    fish --no-config -c "source '$__zellij_tab_file'; sleep 5; and __zellij_auto_tab_name" </dev/null >/dev/null 2>&1 &
    set -g __zellij_tab_timer $last_pid
    disown $__zellij_tab_timer 2>/dev/null
end

function __zellij_auto_tab_name_postexec --on-event fish_postexec
    set -q __zellij_tab_timer; or return
    kill $__zellij_tab_timer 2>/dev/null
    set -e __zellij_tab_timer
end
