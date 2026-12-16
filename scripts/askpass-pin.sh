#!/bin/sh
# SSH_ASKPASS helper for `blacksand merge --pin-file` (scripts/land-pr.ts): answers
# ssh-keygen's security-key PIN prompt ("Enter PIN for ...") with the contents of
# the file BLACKSAND_PIN_FILE names, so the PIN never appears in an argument list.
# The file is opened, unlinked, then read from the open descriptor: the PIN isn't
# left on disk while ssh-keygen waits for the touch, and a second prompt finds
# nothing. ssh sets SSH_ASKPASS_PROMPT=none for a notice such as "confirm user
# presence" (nothing to answer, so this prints nothing); any other prompt, a
# passphrase or a yes/no confirmation, is refused: this only supplies a PIN.
set -eu
case "${SSH_ASKPASS_PROMPT-}" in
  "") ;;
  none) exit 0 ;;
  *) exit 1 ;;
esac
case "${1-}" in
  "Enter PIN for "*) ;;
  *) exit 1 ;;
esac
pin_file=${BLACKSAND_PIN_FILE-}
if [ -z "$pin_file" ] || [ -L "$pin_file" ] || [ ! -f "$pin_file" ]; then
  exit 1
fi
exec 3< "$pin_file"
/bin/rm -f -- "$pin_file"
exec /bin/cat <&3
