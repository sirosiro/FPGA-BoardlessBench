# bash completion for fbb (FPGA-BoardlessBench CLI)

_fbb_completions() {
    local cur prev subcmds
    COMPREPLY=()
    cur="${COMP_WORDS[COMP_CWORD]}"
    prev="${COMP_WORDS[COMP_CWORD-1]}"
    subcmds="new test lab start stop clean inspect import convert plugin debug"

    if [ $COMP_CWORD -eq 1 ]; then
        COMPREPLY=( $(compgen -W "${subcmds}" -- ${cur}) )
        return 0
    fi

    _fbb_scenarios() {
        local scenarios_dir="${FBB_ROOT:-/workspaces/FPGA-BoardlessBench}/tests/scenarios"
        if [ ! -d "$scenarios_dir" ] && [ -d "./tests/scenarios" ]; then
            scenarios_dir="./tests/scenarios"
        fi
        if [ -d "$scenarios_dir" ]; then
            ls -d ${scenarios_dir}/*/ 2>/dev/null | xargs -n1 basename 2>/dev/null
        fi
    }

    _fbb_plugins() {
        local user_plugins_dir="$HOME/.fbb/plugins"
        if [ -d "$user_plugins_dir" ]; then
            ls "$user_plugins_dir" 2>/dev/null
        fi
    }

    case "${COMP_WORDS[1]}" in
        test)
            case "$prev" in
                --plant-sync)
                    COMPREPLY=( $(compgen -W "realtime commit lockstep" -- ${cur}) )
                    return 0
                    ;;
                --plant-start-gate)
                    COMPREPLY=( $(compgen -W "auto write off" -- ${cur}) )
                    return 0
                    ;;
                --chaos-targets)
                    COMPREPLY=( $(compgen -W "i2c spi uio can cdma axi_stall plant_bitflip all" -- ${cur}) )
                    return 0
                    ;;
            esac
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "-b --build-only -s --skip-build -c --clean --chaos --seed --chaos-rate --chaos-targets --stall-min --stall-max --plant-sync --plant-sync-reg --plant-start-gate" -- ${cur}) )
                return 0
            fi
            COMPREPLY=( $(compgen -W "$(_fbb_scenarios)" -- ${cur}) $(compgen -f -- ${cur}) )
            return 0
            ;;
        inspect)
            if [ $COMP_CWORD -eq 2 ]; then
                COMPREPLY=( $(compgen -W "dts" -- ${cur}) )
                return 0
            fi
            COMPREPLY=( $(compgen -W "$(_fbb_scenarios)" -- ${cur}) $(compgen -f -- ${cur}) )
            return 0
            ;;
        lab|start)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--stop" -- ${cur}) )
                return 0
            fi
            COMPREPLY=( $(compgen -W "$(_fbb_scenarios)" -- ${cur}) $(compgen -f -- ${cur}) )
            return 0
            ;;
        clean)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--cleanall" -- ${cur}) )
                return 0
            fi
            COMPREPLY=( $(compgen -W "$(_fbb_scenarios)" -- ${cur}) $(compgen -f -- ${cur}) )
            return 0
            ;;
        debug)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--server-only --stop-server --status --no-build -c --clean --target-bin" -- ${cur}) )
                return 0
            fi
            COMPREPLY=( $(compgen -W "$(_fbb_scenarios)" -- ${cur}) $(compgen -f -- ${cur}) )
            return 0
            ;;
        import|convert)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "-o --output-dir --base-addr --device-name --stdout --table" -- ${cur}) )
                return 0
            fi
            COMPREPLY=( $(compgen -f -- ${cur}) )
            return 0
            ;;
        plugin)
            if [ $COMP_CWORD -eq 2 ]; then
                COMPREPLY=( $(compgen -W "list install remove man manual validate link" -- ${cur}) )
                return 0
            fi
            case "${COMP_WORDS[2]}" in
                list)
                    if [[ "$cur" == -* ]]; then
                        COMPREPLY=( $(compgen -W "-v --verbose" -- ${cur}) )
                        return 0
                    fi
                    ;;
                man|manual)
                    if [[ "$cur" == -* ]]; then
                        COMPREPLY=( $(compgen -W "-a --all" -- ${cur}) )
                        return 0
                    fi
                    COMPREPLY=( $(compgen -W "$(_fbb_plugins)" -- ${cur}) )
                    return 0
                    ;;
                remove)
                    COMPREPLY=( $(compgen -W "$(_fbb_plugins)" -- ${cur}) )
                    return 0
                    ;;
                validate|link|install)
                    COMPREPLY=( $(compgen -f -- ${cur}) )
                    return 0
                    ;;
            esac
            ;;
        new)
            if [ "$prev" = "--target" ]; then
                COMPREPLY=( $(compgen -W "zynq7000 imx8mp" -- ${cur}) )
                return 0
            fi
            ;;
    esac
}

complete -F _fbb_completions fbb
