# Started by Histone in place of your own .zshenv.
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

# Tells Histone where a prompt begins, and which command starts and how it ends, with
# the marks that many terminals know.
_histone_prompt() {
  local code=$?
  emulate -L zsh
  if (( ${+_histone_since} )); then
    builtin printf '\e]133;D;%d;duration=%.0f\a' $code $(( (EPOCHREALTIME - _histone_since) * 1000 ))
    unset _histone_since
  fi
  builtin printf '\e]133;A\a'
}
_histone_command() {
  emulate -L zsh
  typeset -g _histone_since=$EPOCHREALTIME
  local text=${1//\%/%25}
  # A script that was pasted is too long to be shown anywhere.
  (( ${#text} > 2000 )) && text=
  builtin printf '\e]133;C;cmdline_url=%s\a' ${${text//$'\n'/%0a}//[[:cntrl:]]/}
}
if [[ -o interactive ]] && zmodload -F zsh/datetime p:EPOCHREALTIME; then
  precmd_functions+=(_histone_prompt)
  preexec_functions+=(_histone_command)
fi

[[ -r ${ZDOTDIR-$HOME}/.zshenv ]] && source ${ZDOTDIR-$HOME}/.zshenv
