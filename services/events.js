import Web3 from 'web3'

import graph from '@/services/graph'
import { fromPoolIndex } from '@/services/eventIndex'
import { download } from '@/store/snark'
import networkConfig, { enabledChains, blockSyncInterval } from '@/networkConfig'
import InstanceABI from '@/abis/Instance.abi.json'
import { CONTRACT_INSTANCES, eventsType, httpConfig } from '@/constants'
import { sleep, formatEvents, capitalizeFirstLetter } from '@/utils'

let store
if (process.browser) {
  window.onNuxtReady(({ $store }) => {
    store = $store
  })
}

const MAX_REQUESTS = 5 // eth_getLogs requests at the same time, for all pools together
const UPDATE_LIFETIME = 3 * 1000 // lookups within this time share one update
const MIN_RANGE = 1000 // blocks, smaller requests are not tried
const REORG_BLOCKS = blockSyncInterval / 2 // loaded again on the next update, also if the RPC node was behind

let activeRequests = 0
const waitingRequests = []

async function requestLogs(getLogs, range, retries, currentBlock) {
  const { fromBlock, toBlock } = range
  const size = (toBlock === 'latest' ? currentBlock : toBlock) - fromBlock + 1

  for (let attempt = 1; ; attempt++) {
    let isTooWide = false

    if (activeRequests < MAX_REQUESTS) {
      activeRequests++
    } else {
      await new Promise((resolve) => waitingRequests.push(resolve))
    }

    try {
      return await getLogs(range)
    } catch (err) {
      // Public RPCs have different limits, also behind one URL, so the same range is tried twice
      isTooWide =
        attempt > 1 &&
        size > MIN_RANGE &&
        size <= blockSyncInterval &&
        /range|blocks|results/i.test(err.message)

      if (attempt > retries && !isTooWide) {
        throw err
      }
    } finally {
      const next = waitingRequests.shift()
      if (next) {
        next()
      } else {
        activeRequests--
      }
    }

    if (isTooWide) {
      const middle = fromBlock + Math.floor(size / 2)
      const first = await requestLogs(getLogs, { fromBlock, toBlock: middle - 1 }, retries)
      return first.concat(await requestLogs(getLogs, { fromBlock: middle, toBlock }, retries, currentBlock))
    }
    // maximum 5 second buffer for rate-limiting
    await sleep(1000 * attempt)
  }
}

/**
 * Loads logs from RPC in block ranges that don't overlap. Stops at the first range that can't be loaded:
 * the returned events are complete up to lastBlock, the next update continues from there
 */
export async function scanLogs({
  fromBlock,
  currentBlock,
  getLogs,
  blockRange = blockSyncInterval,
  onProgress
}) {
  const ranges = []
  for (let from = fromBlock; from <= currentBlock; from += blockRange) {
    const to = from + blockRange - 1
    ranges.push({ fromBlock: from, toBlock: Math.min(to, currentBlock) })
  }

  if (ranges.length === 1) {
    ranges[0].toBlock = 'latest'
  }

  const retries = ranges.length > 1 ? 5 : 1
  let events = []

  for (let i = 0; i < ranges.length; i += MAX_REQUESTS) {
    const batch = ranges.slice(i, i + MAX_REQUESTS)
    const results = await Promise.all(
      batch.map((range) =>
        requestLogs(getLogs, range, retries, currentBlock).catch((err) => ({ err, range }))
      )
    )

    for (const result of results) {
      if (result.err) {
        console.error('scanLogs has error:', result.err.message)
        return { events, lastBlock: result.range.fromBlock - 1, isComplete: false }
      }
      events = events.concat(result)
    }

    if (onProgress && ranges.length > 1) {
      onProgress((i + batch.length) / ranges.length)
    }
  }

  return { events, lastBlock: Math.max(fromBlock - 1, currentBlock), isComplete: true }
}

class EventService {
  constructor({ netId, amount, currency, factoryMethods }) {
    this.idb = window.$nuxt.$indexedDB(netId)

    const { nativeCurrency } = networkConfig[`netId${netId}`]
    const hasCache = enabledChains.includes(netId.toString())

    this.netId = netId
    this.amount = amount
    this.currency = currency

    this.factoryMethods = factoryMethods
    this.contract = this.getContract({ netId, amount, currency })

    this.isNative = nativeCurrency === this.currency
    this.hasCache = hasCache && (this.isNative || Number(netId) === 1)

    this.updates = {}
    this.reads = {}
  }

  getInstanceName(type) {
    return `${type}s_${this.netId}_${this.currency}_${this.amount}`
  }

  updateEventProgress(percentage, type) {
    // Checks in the background don't open the loader
    if (store?.state.loading.enabled) {
      store.dispatch('loading/updateProgress', {
        message: `Fetching past ${type} events`,
        progress: Math.ceil(percentage * 100)
      })
    }
  }

  async getEvents(type) {
    let cachedEvents = await this.getEventsFromDB(type)

    if (!cachedEvents && this.hasCache) {
      cachedEvents = await this.getEventsFromCache(type)
    }

    return cachedEvents
  }

  updateEvents(type, cachedEvents) {
    if (!this.updates[type]) {
      const clear = () => {
        delete this.updates[type]
      }
      this.updates[type] = this.loadNewEvents(type, cachedEvents)
      this.updates[type].then((r) => (r.isComplete ? setTimeout(clear, UPDATE_LIFETIME) : clear()), clear)
    }

    return this.updates[type]
  }

  async loadNewEvents(type, cachedEvents) {
    const { deployedBlock } = networkConfig[`netId${this.netId}`]

    const savedEvents = cachedEvents || (await this.getEvents(type))

    const newEvents = await this.getEventsFromBlock({
      type,
      fromBlock: savedEvents?.lastBlock ? savedEvents.lastBlock + 1 : deployedBlock,
      checkedBlock: savedEvents?.checkedBlock,
      graphMethod: `getAll${capitalizeFirstLetter(type)}s`
    })

    // The newer one is right if a reorg has moved an event
    const events = new Map()
    for (const event of [].concat(savedEvents?.events || [], newEvents.events)) {
      events.set(type === eventsType.DEPOSIT ? event.leafIndex : event.nullifierHash, event)
    }

    const allEvents = Array.from(events.values()).sort((a, b) => {
      if (a.leafIndex && b.leafIndex) {
        return a.leafIndex - b.leafIndex
      }
      return a.blockNumber - b.blockNumber
    })

    this.saveEvents({
      type,
      lastBlock: Math.max(newEvents.lastBlock, savedEvents?.checkedBlock || 0), // a failed update doesn't lower it
      events: savedEvents?.isSaved ? newEvents.events : allEvents
    })

    return {
      events: allEvents,
      lastBlock: newEvents.lastBlock,
      isComplete: newEvents.isComplete
    }
  }

  // Prepares the following findEvent calls
  async preload(type) {
    const isIndexed = await fromPoolIndex(this, () => true)

    if (!isIndexed) {
      await this.updateEvents(type)
    }
  }

  async getLatestDeposits() {
    const status = await fromPoolIndex(this, (index) => index.status())

    if (status) {
      const { latest } = status.pools.find(({ id }) => id === `${this.currency}-${this.amount}`)
      return latest.map(({ leafIndex, time }) => ({ leafIndex, timestamp: time }))
    }

    const graphEvents = await this.getEventsFromGraph({ methodName: 'getStatistic' })
    return graphEvents?.events
  }

  // Only from the index
  getMerkleProof(commitment, options) {
    return fromPoolIndex(
      this,
      async (index, pool) =>
        (await index.findDeposit(pool, commitment)) && index.merkleProof(pool, commitment),
      options
    )
  }

  // isStrict: throws if the event is not found, but some events could not be loaded
  async findEvent({ eventName, eventToFind, type, isStrict }) {
    const indexedEvent = await fromPoolIndex(this, (index, pool) => index.findEvent(pool, type, eventToFind))

    if (indexedEvent) {
      return { ...indexedEvent, timestamp: indexedEvent.time }
    }

    // It's normal that a note isn't spent, but its deposit must exist: look for it without the index too
    if (indexedEvent !== undefined && type === eventsType.WITHDRAWAL) {
      return
    }

    const instanceName = this.getInstanceName(type)

    let event = await this.idb.getFromIndex({
      storeName: instanceName,
      indexName: eventName,
      key: eventToFind
    })

    if (event) {
      return event
    }

    let savedEvents
    if (!this.updates[type]) {
      if (!this.reads[type]) {
        const clear = () => {
          delete this.reads[type]
        }
        this.reads[type] = this.getEvents(type)
        this.reads[type].then(clear, clear)
      }
      savedEvents = await this.reads[type]
      event = savedEvents?.events.find((event) => event[eventName] === eventToFind)
      if (event) {
        return event
      }
    }

    const { events, isComplete } = await this.updateEvents(type, savedEvents)
    event = events.find((event) => event[eventName] === eventToFind)

    if (!event && !isComplete && isStrict) {
      throw new Error(`${type} events are not complete`)
    }
    return event
  }

  getContract({ netId, amount, currency }) {
    const config = networkConfig[`netId${netId}`]
    const address = config.tokens[currency].instanceAddress[amount]
    return this.factoryMethods.getContract(address)
  }

  async getEventsFromCache(type) {
    try {
      const instanceName = this.getInstanceName(type)
      if (this.isNative && !CONTRACT_INSTANCES.includes(String(this.amount))) {
        console.error(`Amount doesn't includes in contract instances`)
        return
      }

      const module = await download({
        contentType: 'string',
        name: `events/${instanceName}.json.gz`
      })

      if (module) {
        const events = JSON.parse(module)

        return {
          events,
          lastBlock: events[events.length - 1].blockNumber
        }
      }

      return {
        events: [],
        lastBlock: ''
      }
    } catch (err) {
      return undefined
    }
  }

  async getEventsFromDB(type) {
    try {
      const instanceName = this.getInstanceName(type)
      const savedEvents = await this.idb.getAll({ storeName: instanceName })

      if (!savedEvents || !savedEvents.length) {
        return undefined
      }

      const lastUpdate = await this.idb.getFromIndex({
        storeName: 'lastEvents',
        indexName: 'name',
        key: instanceName
      })

      return {
        events: savedEvents,
        isSaved: true,
        lastBlock: savedEvents[savedEvents.length - 1].blockNumber,
        checkedBlock: lastUpdate?.blockNumber
      }
    } catch (err) {
      return undefined
    }
  }

  async getEventsFromGraph({ fromBlock, methodName }) {
    try {
      const { events, lastSyncBlock } = await graph[methodName]({
        fromBlock,
        netId: this.netId,
        amount: this.amount,
        currency: this.currency
      })
      return {
        events,
        lastBlock: lastSyncBlock
      }
    } catch (err) {
      return undefined
    }
  }

  async getEventsFromRpc({ fromBlock, type }) {
    try {
      const { events, ...result } = await scanLogs({
        fromBlock,
        currentBlock: await this.factoryMethods.getBlockNumber(),
        getLogs: (range) => this.contract.getPastEvents(capitalizeFirstLetter(type), range),
        onProgress: (progress) => this.updateEventProgress(progress, type)
      })

      return { events: formatEvents(events, type), ...result }
    } catch (err) {
      return { events: [], lastBlock: fromBlock - 1, isComplete: false }
    }
  }

  // RPC loads only the blocks after the reply of The Graph and after the last complete update
  async getEventsFromBlock({ fromBlock, checkedBlock = 0, graphMethod, type }) {
    const graphEvents = await this.getEventsFromGraph({ fromBlock, methodName: graphMethod })
    const rpcEvents = await this.getEventsFromRpc({
      fromBlock: Math.max(graphEvents?.lastBlock || fromBlock, checkedBlock - REORG_BLOCKS),
      type
    })

    return {
      ...rpcEvents,
      events: [].concat(graphEvents?.events || [], rpcEvents.events)
    }
  }

  async saveEvents({ events, lastBlock, type }) {
    try {
      if (this.idb.isBlocked) {
        return
      }

      const instanceName = this.getInstanceName(type)

      if (events.length) {
        await this.idb.createMultipleTransactions({
          data: events,
          storeName: instanceName
        })
      }

      // Only after the events are stored: the next update starts from this block
      await this.idb.putItem({
        data: {
          blockNumber: lastBlock,
          name: instanceName
        },
        storeName: 'lastEvents'
      })
    } catch (err) {
      console.error('saveEvents has error:', err.message)
    }
  }
}

class EventsFactory {
  instances = new Map()

  constructor(rpcUrl) {
    const httpProvider = new Web3.providers.HttpProvider(rpcUrl, httpConfig)

    this.provider = new Web3(httpProvider).eth
  }

  getBlockNumber = () => {
    return this.provider.getBlockNumber()
  }

  getContract = (address) => {
    return new this.provider.Contract(InstanceABI, address)
  }

  getService = (payload) => {
    const instanceName = `${payload.netId}_${payload.currency}_${payload.amount}`

    if (this.instances.has(instanceName)) {
      return this.instances.get(instanceName)
    }

    const instance = new EventService({
      ...payload,
      factoryMethods: {
        getContract: this.getContract,
        getBlockNumber: this.getBlockNumber
      }
    })
    this.instances.set(instanceName, instance)
    return instance
  }
}

export { EventsFactory }
