// Loaded with `node --require` into a plugin hook process (argv[2] === "hook"): any connection that process opens is
// written to the file named by BONEZ_TEST_NET_LOG, and goes on. A fast-path hook must only do local work and spawn its
// background worker, so a test checks "it opened no connection of its own" in place of how many milliseconds it took
// (a number that moves with the machine's load). The detached worker it starts (argv[2] is not "hook") is not logged.
const { appendFileSync } = require("node:fs")
const net = require("node:net")
const log = process.env.BONEZ_TEST_NET_LOG
if (log && process.argv[2] === "hook") {
  const connect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args) {
    appendFileSync(log, `connect ${JSON.stringify(args[0])}\n`)
    return connect.apply(this, args)
  }
}
