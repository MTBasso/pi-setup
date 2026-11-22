# Delete list

What foreman-pi machinery is deliberately **not** carried over into `pi-setup`,
and why. Filled in by step 15 of `docs/plans/pi-setup-v0.1.md`; the bash-guard
section below was written by step 13, which ports the extension with behaviour
unchanged and records its tuning candidates here instead of editing them.

## bash-guard tuning candidates

Left as-is on purpose (the grill chose fidelity over trimming: the guardrail's
value is that it is already known-good, and every one of these is a one-file
diff to revisit later). Not bugs — except where marked, which are defects the
port fixed or noted.

- **`git` prompts on every git command**, including read-only `git status` /
  `git log` / `git diff`. By design in the source, but it is the noisiest part
  of the main-session experience.
- **Read-only disk commands prompt**: `lsblk` is flagged medium, so a harmless
  `lsblk` interrupts the session.
- **Redirection and pipes prompt on their own**: `>`/`>>`/`2>` and `|` each add
  a reason, so `echo hi > notes.txt` needs confirmation.
- **The headless `rm` pattern is greedy**: `aws s3 rm s3://bucket --recursive`
  is blocked with the reason "recursive delete (rm -r / -rf / -Rf)" because
  `\s-` + `-\brecursive\b` matches the double dash. Blocking is right, the
  reason is misleading.
- **`-rf` does not report "forced delete (-f)"**: the check is
  `arg.includes("-f")`, and `"-rf"` does not contain `"-f"`. The reason list is
  cosmetic, so this only thins the explanation.
- **`hasFlag()` is close to dead code**: `flag.length === 2 && a.startsWith("-")`
  matches `-i` and anything starting `-i`, so `sed -i.bak` prompts and `sed
  --in-place` is handled by the separate `includes` check.
- **No escalation for output redirection into devices**: redirection is pinned
  to medium, so `foo > /dev/sda` is a medium prompt rather than a high one.
- **`bash` tool calls only**: the `powershell` tool (Windows) and `write`/`edit`
  are not intercepted. Irrelevant on this machine, load-bearing if the package
  is ever used cross-platform.
- **`MAIN_DISABLED_BLOCKED` is derived by string-matching `pattern.source`** for
  `git\s+commit|git\s+pull|git\s+push`, so renaming or reformatting those
  patterns silently changes which operations the disabled-mode floor keeps.

Fixed during the port (not a tuning choice): the source read its own flags as
`pi.getFlag("--bash-guard-auto-allow")` / `pi.getFlag("--bash-guard-disabled")`,
but pi registers extension flags without the `--` prefix and `getFlag` only
resolves exact registered names — both reads returned `undefined`, so
`--bash-guard-auto-allow` and `--bash-guard-disabled` were dead. The port reads
the bare names, and `extensions/bash-guard/index.test.ts` asserts both flags
take effect.
