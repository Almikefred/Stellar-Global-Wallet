# Pause scope and timelocked role grants (#376, #377)

## Pause scope (#376)

`globe-wallet` has two independent pause switches:

| Switch | Who can set | Who can clear | Error |
|---|---|---|---|
| `pause_sends` / `unpause_sends` (`SendsPaused`) | `pauser` or admin | admin only | `SendsPaused` (1044) |
| `pause` / `unpause` (`Paused`) | `Role::Pauser` holder or admin | same | `ContractPaused` (1039) |

**Both switches gate `send` only.** Every other entry point keeps working
while paused, in particular:

- recovery: `initiate_recovery`, `approve_recovery`,
  `revoke_recovery_approval`, `execute_recovery`, `cancel_recovery`
- guardian management: `add_guardian`, `remove_guardian`,
  `apply_guardian_change`, `cancel_guardian_change`
- admin rotation: `propose_admin`, `accept_admin`, `cancel_admin_transfer`
- governance: upgrades, allowlist, role grants/revocations

Threat model: the pauser is a hot incident key. If it is stolen the
attacker can at most stop payments; it must never be able to block the
guardians from replacing a compromised admin. Pause state survives a
recovery and the new admin can lift it. Covered by
`test_recovery_executes_while_sends_and_contract_paused` and
`test_guardian_changes_and_admin_transfer_work_while_paused`.

## Timelocked role grants (#377)

`grant_role` no longer takes effect immediately. It queues
`PendingRoleGrant(role, account) -> ready_at` (`ROLE_GRANT_DELAY_LEDGERS`,
one day) and emits `role_grant_proposed`. After the delay the admin calls
`execute_role_grant` (emits `role_granted`); before that the grant fails
with `RoleGrantNotReady`. `cancel_role_grant` discards a queued grant.
`pending_role_grant(role, account)` exposes the ready ledger.

`revoke_role` stays immediate on purpose: it only removes privilege, and
delaying it would keep a compromised holder active for the whole window.
It also discards any queued grant of the same role to the same account.

Failure modes:

- compromised admin queues a grant to itself or an accomplice: monitoring
  sees `role_grant_proposed`; guardians recover the admin (1-day recovery
  timelock) and the new admin cancels the grant.
- duplicate proposals or re-granting a held role: `RoleGrantAlreadyPending`.
