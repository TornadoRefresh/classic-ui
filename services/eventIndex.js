import Web3 from 'web3'

import { openIndex } from '@/lib/tornado-index'
import { httpConfig, INDEX_PUBLIC_KEY, INDEX_URL } from '@/constants'

const SYNC_LIFETIME = 10 * 1000 // reads within this time share one update from RPC
const IDLE_LIMIT = 60 * 1000 // the index is given up if nothing arrives for this long
const RETRY_AFTER = 5 * 60 * 1000

let current = {}

function open({ key, url, rpcUrl }) {
  const provider = new Web3.providers.HttpProvider(rpcUrl, httpConfig)
  const state = { key, activity: Date.now() }

  const call = (method, params) =>
    new Promise((resolve, reject) => {
      provider.send({ jsonrpc: '2.0', id: 1, method, params }, (err, response) => {
        if (err || !response || response.error || response.result === undefined) {
          reject(new Error((err || response?.error)?.message || 'RPC has sent no result'))
        } else {
          state.activity = Date.now()
          resolve(response.result)
        }
      })
    })

  const onProgress = (pack, dataset, done, total) => {
    state.activity = Date.now()

    const { $store } = window.$nuxt
    if (pack === 'pools' && $store.state.loading.enabled) {
      const progress = Math.ceil((done / total) * 100)
      $store.dispatch('loading/updateProgress', { message: 'Loading event index', progress })
    }
  }

  const mirrors = url.split(',').map((mirror) => mirror.trim())
  state.index = openIndex({ mirrors, publicKey: INDEX_PUBLIC_KEY, call, onProgress })
  return state
}

function sync(state) {
  if (!state.synced) {
    state.synced = state.index.status().then(({ stale }) => {
      if (stale) {
        throw new Error('the published data is too old')
      }
      return state.index.sync()
    })
    const clear = () => {
      state.synced = undefined
    }
    state.synced.then(() => setTimeout(clear, SYNC_LIFETIME), clear)
  }

  return state.synced
}

/**
 * Reads from the index of Ethereum Mainnet events, unless its URL was removed in the settings. It always loads the data of all pools,
 * so neither its host nor RPC learn which pool or note is used.
 * Returns undefined if the index is turned off or can't be used, then the data must be loaded without it
 */
export async function fromIndex(read, { isSynced = false, isFresh = false } = {}) {
  const url = window.localStorage.getItem('indexUrl') ?? INDEX_URL
  if (!url) {
    return undefined
  }

  const rpcUrl = window.$nuxt.$store.getters['settings/getRpc'](1).url
  const key = `${url} ${rpcUrl}`

  if (current.key === key && Date.now() - current.failedAt < RETRY_AFTER) {
    return undefined
  }

  let state
  let timer

  try {
    if (current.key !== key || current.failedAt) {
      if (current.index) {
        current.index.close()
      }
      current = { key, failedAt: Date.now() } // stays if it can't be opened
      current = open({ key, url, rpcUrl })
    }

    state = current
    state.activity = Date.now()

    const idle = new Promise((resolve, reject) => {
      timer = setInterval(() => {
        if (Date.now() - state.activity > IDLE_LIMIT) {
          reject(new Error('timed out'))
        }
      }, 1000)
    })

    const load = async () => {
      if (isFresh) {
        state.synced = undefined
      }
      if (isSynced) {
        await sync(state)
      }
      return read(state.index)
    }

    return await Promise.race([load(), idle])
  } catch (err) {
    console.error("Event index can't be used, loading without it:", err.message)

    if (state) {
      state.failedAt = Date.now()
      state.index.close()
    }

    return undefined
  } finally {
    clearInterval(timer)
  }
}

export function fromPoolIndex({ netId, currency, amount }, read, options) {
  if (Number(netId) !== 1) {
    return undefined
  }

  return fromIndex((index) => read(index, `${currency}-${amount}`), { isSynced: true, ...options })
}
