#!/usr/bin/env node
// agy-bridge: account management CLI for the Magpie Antigravity bridge.
import { accountsRootDir, listAccounts } from "../accounts.mjs"
import { ImportError, importAccount, importManifest, removeAccount, replaceAccountCredential } from "../accounts-import.mjs"

import { wslDistro } from "../platform.mjs"

const USAGE = `Usage:
  agy-bridge accounts list
  agy-bridge accounts import <name> <agy-profile-dir | antigravity-oauth-token file>
  agy-bridge accounts import --manifest <manifest.json>
  agy-bridge accounts replace <name> <agy-profile-dir | antigravity-oauth-token file>
                                 replace only the credential; conversations stay
  agy-bridge accounts remove <name>
                                 delete the profile on disk (remove its Magpie row too)

import never overwrites an existing account; use replace for that. Paths are on this machine.`

export function main(argv, { out = console.log, env = process.env } = {}) {
  const [area, action, ...rest] = argv
  try {
    if (wslDistro(env) && area === "accounts") {
      out("Windows-to-WSL mode supports only the distro default account; host account import/list is unavailable. Run agy inside the configured distro.")
      return 1
    }
    if (area === "accounts" && action === "list") {
      out(`accounts root: ${accountsRootDir(env)}`)
      for (const account of listAccounts(env, { refresh: true })) out(account.name ?? "(default: agy global sign-in)")
      return 0
    }
    if (area === "accounts" && action === "import") {
      const created = rest[0] === "--manifest" && rest.length === 2
        ? importManifest(rest[1], env)
        : rest.length === 2 && !rest[0].startsWith("-") ? importAccount(rest[0], rest[1], env) : null
      if (!created) { out(USAGE); return 2 }
      for (const item of created) out(`imported ${item.name} -> ${item.dir}`)
      out("Refresh Magpie's model list to see the new account(s).")
      return 0
    }
    if (area === "accounts" && action === "replace") {
      if (rest.length !== 2 || rest[0].startsWith("-")) { out(USAGE); return 2 }
      const replaced = replaceAccountCredential(rest[0], rest[1], env)
      out(`replaced the credential of ${replaced.name} -> ${replaced.dir}`)
      out("Restart Magpie, or sign in again from Magpie, so running agy processes pick it up.")
      return 0
    }
    if (area === "accounts" && action === "remove") {
      if (rest.length !== 1 || rest[0].startsWith("-")) { out(USAGE); return 2 }
      const removed = removeAccount(rest[0], env)
      out(`removed ${removed.name} (${removed.dir})`)
      out("Remove its row in Magpie too; a remaining row reports that the account needs signing in again.")
      return 0
    }
    out(USAGE)
    return area === "--help" || area === "-h" || area === "help" ? 0 : 2
  } catch (error) {
    if (!(error instanceof ImportError)) throw error
    console.error(`error: ${error.message}`)
    return 1
  }
}

import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2))
