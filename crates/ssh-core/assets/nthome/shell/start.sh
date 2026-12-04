#!/bin/sh
# nanoTunnel shell launcher (~/.nanotunnel/shell/start.sh). Managed file: the
# nanoTunnel app rewrites it on update; change settings in the app instead.
# POSIX sh. Reads ~/.nanotunnel/shell/config (KEY=VALUE, never sourced).
# Your own ~/.zshrc, ~/.bashrc, ~/.profile are never modified.
NT_HOME=$HOME/.nanotunnel
STYLE=default
PREFER=zsh
THEME=night-owl
INCLUDE_USER_RC=1
if [ -r "$NT_HOME/shell/config" ]; then
  while IFS='=' read -r k v || [ -n "$k" ]; do
    case $k in
      STYLE) STYLE=$v ;;
      PREFER) PREFER=$v ;;
      THEME) THEME=$v ;;
      INCLUDE_USER_RC) INCLUDE_USER_RC=$v ;;
    esac
  done < "$NT_HOME/shell/config"
fi
case $THEME in ''|*[!A-Za-z0-9_.-]*) THEME=night-owl ;; esac
[ -r "$NT_HOME/themes/$THEME.omp.json" ] || THEME=night-owl
case $INCLUDE_USER_RC in 0) ;; *) INCLUDE_USER_RC=1 ;; esac

COLORTERM=truecolor
export COLORTERM

if [ "$STYLE" = styled ]; then
  NT_THEME=$THEME
  NT_INCLUDE_USER_RC=$INCLUDE_USER_RC
  # lets your own rc files skip their prompt setup: [ -n "$NANOTUNNEL_SHELL" ]
  NANOTUNNEL_SHELL=styled
  # oh-my-posh keeps its cache here instead of ~/.cache
  OMP_CACHE_DIR=$NT_HOME/cache/oh-my-posh
  export NT_HOME NT_THEME NT_INCLUDE_USER_RC NANOTUNNEL_SHELL OMP_CACHE_DIR
  if [ "$PREFER" != bash ] && command -v zsh >/dev/null 2>&1; then
    ZDOTDIR=$NT_HOME/shell/zsh
    export ZDOTDIR
    exec zsh -l
  fi
  if command -v bash >/dev/null 2>&1; then
    exec bash --rcfile "$NT_HOME/shell/bash/bashrc" -i
  fi
  echo "nanoTunnel shell needs bash or zsh on this server, and neither is installed; starting your normal shell." >&2
fi
exec "${SHELL:-/bin/sh}" -l
