// A small RCON client. RCON is Minecraft's remote admin console: the eval
// host uses it to lay out plots and to read the world's state for checks.
// It keeps one connection open and sends one command at a time.
import net from 'node:net'

const TYPE_LOGIN = 3
const TYPE_COMMAND = 2
// The server splits a reply longer than 4096 bytes over several packets and
// does not say which is the last. So after a full packet the client sends a
// packet of a type the server does not know. The server answers it with
// "Unknown request", after the rest of the reply. The marker cannot be sent
// with the command: the server reads one packet at a time and closes the
// connection when two arrive together.
const TYPE_MARKER = 100
const FULL_PACKET_BYTES = 4000
const LOGIN_ID = 1

/**
 * Open a connection and log in.
 * @returns {Promise<{ send: (command: string) => Promise<string>, close: () => void }>}
 */
export function connectRcon ({ host = '127.0.0.1', port, password, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host)
    let buffer = Buffer.alloc(0)
    let loggedIn = false
    let closedBy = null
    let nextId = 2
    let current = null // the command being answered
    let queue = Promise.resolve()

    const fail = (error) => {
      if (closedBy) return
      closedBy = error
      clearTimeout(loginTimer)
      socket.destroy()
      if (current) {
        clearTimeout(current.timer)
        current.reject(error)
        current = null
      }
      reject(error) // no effect once the login has resolved
    }
    const write = (id, type, body) => {
      const text = Buffer.from(body, 'utf8')
      const packet = Buffer.alloc(14 + text.length)
      packet.writeInt32LE(10 + text.length, 0)
      packet.writeInt32LE(id, 4)
      packet.writeInt32LE(type, 8)
      text.copy(packet, 12)
      socket.write(packet)
    }
    const sendOne = (command) => new Promise((resolve, reject) => {
      if (closedBy) return reject(closedBy)
      const id = nextId
      nextId += 2
      const timer = setTimeout(() => fail(new Error(`RCON did not answer in time: ${command.slice(0, 60)}`)), timeoutMs)
      current = { id, reply: '', marked: false, resolve, reject, timer }
      write(id, TYPE_COMMAND, command)
    })
    const finish = () => {
      clearTimeout(current.timer)
      const done = current
      current = null
      done.resolve(done.reply)
    }
    const connection = {
      /** Send one command. Resolves with its whole reply. */
      send (command) {
        const sent = queue.then(() => sendOne(command))
        queue = sent.catch(() => {})
        return sent
      },
      close () {
        fail(new Error('the RCON connection was closed'))
      }
    }

    const loginTimer = setTimeout(() => fail(new Error('RCON did not answer the login in time')), timeoutMs)
    socket.on('connect', () => write(LOGIN_ID, TYPE_LOGIN, password))
    socket.on('error', fail)
    socket.on('close', () => fail(new Error('the server closed the RCON connection')))
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data])
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readInt32LE(0)) {
        const length = buffer.readInt32LE(0)
        const id = buffer.readInt32LE(4)
        const type = buffer.readInt32LE(8)
        const body = buffer.subarray(12, 4 + length - 2).toString('utf8')
        buffer = buffer.subarray(4 + length)
        if (!loggedIn) {
          if (id === -1) return fail(new Error('RCON login failed: wrong password'))
          // The login is answered with type 2. An empty type 0 packet may
          // come first, and it is not the answer.
          if (id !== LOGIN_ID || type !== TYPE_COMMAND) continue
          loggedIn = true
          clearTimeout(loginTimer)
          resolve(connection)
        } else if (current && id === current.id) {
          current.reply += body
          if (Buffer.byteLength(body) >= FULL_PACKET_BYTES) {
            if (!current.marked) write(id + 1, TYPE_MARKER, '')
            current.marked = true
          } else if (!current.marked) {
            finish()
          }
        } else if (current && id === current.id + 1) {
          finish()
        }
      }
    })
  })
}
