# Started by Histone in place of your own .zshenv, for a tab that has a history.
# Gives ZDOTDIR back first, so that zsh finds your own files from here on.
if [[ -n ${HISTONE_ZDOTDIR-} ]]; then
  export ZDOTDIR=$HISTONE_ZDOTDIR
else
  unset ZDOTDIR
fi
typeset -g _histone_history=${HISTONE_HISTORY-}
unset HISTONE_ZDOTDIR HISTONE_HISTORY

# At the first prompt, when zsh has read the history that all tabs share. What
# fc reads counts as saved, so it isn't written to that history again.
_histone_remember() {
  emulate -L zsh
  builtin fc -R -- $_histone_history
  command rm -f -- $_histone_history
  precmd_functions=(${precmd_functions:#_histone_remember})
  unset _histone_history
  unfunction _histone_remember
}
[[ -o interactive && -r $_histone_history ]] && precmd_functions+=(_histone_remember)

[[ -r ${ZDOTDIR-$HOME}/.zshenv ]] && source ${ZDOTDIR-$HOME}/.zshenv
