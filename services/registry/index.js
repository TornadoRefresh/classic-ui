import namehash from 'eth-ens-namehash'
import { BigNumber as BN } from 'bignumber.js'
import { toChecksumAddress, isAddress } from 'web3-utils'

// Reuse the unified graph service
import { graph, fromIndex } from '@/services'
import networkConfig from '@/networkConfig'
import { REGISTRY_DEPLOYED_BLOCK } from '@/constants'
import { sleep } from '@/utils'

import AggregatorABI from '@/abis/Aggregator.abi.json'
import RelayerRegistryABI from '@/abis/RelayerRegistry.abi.json'

const MIN_STAKE_BALANCE = '0X1B1AE4D6E2EF500000' // 500 TORN
const MAX_RECORDS_LEN = 20

// Number of recent blocks to query via RPC to cover subgraph indexing lag (~40 mins)
const SAFE_WINDOW_BLOCKS = 200

// ---------- Multicall3 (Supports allowFailure for batch resilience) ----------
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11'
const MULTICALL3_ABI = [
  {
    inputs: [
      {
        components: [
          { internalType: 'address', name: 'target', type: 'address' },
          { internalType: 'bool', name: 'allowFailure', type: 'bool' },
          { internalType: 'bytes', name: 'callData', type: 'bytes' }
        ],
        internalType: 'struct Multicall3.Call3[]',
        name: 'calls',
        type: 'tuple[]'
      }
    ],
    name: 'aggregate3',
    outputs: [
      {
        components: [
          { internalType: 'bool', name: 'success', type: 'bool' },
          { internalType: 'bytes', name: 'returnData', type: 'bytes' }
        ],
        internalType: 'struct Multicall3.Result[]',
        name: 'returnData',
        type: 'tuple[]'
      }
    ],
    stateMutability: 'payable',
    type: 'function'
  }
]

// Pre-fetch the exact ABI outputs for `relayersData` to preserve field names during decoding
const RELAYERS_DATA_ABI = AggregatorABI.find(
  (item) => item.type === 'function' && item.name === 'relayersData'
)

// The contract expects a fixed-size array `string[20]`. Pad with empty strings if needed.
const subdomains = Object.values(networkConfig).map(({ ensSubdomainKey }) => ensSubdomainKey)
while (subdomains.length < 20) subdomains.push('')

const validRelayersCache = new Map()
const VALID_RELAYERS_TTL_MS = 60 * 1000 // 1-minute cache

class RelayerRegister {
  constructor(provider) {
    this.provider = provider
    this.$indexedDB = window.$nuxt.$indexedDB(1)

    const { registryContract, aggregatorContract } = networkConfig.netId1
    this.aggregatorAddress = aggregatorContract

    this.aggregator = new this.provider.Contract(AggregatorABI, aggregatorContract)
    this.relayerRegistry = new this.provider.Contract(RelayerRegistryABI, registryContract)
    this.multicall3 = new this.provider.Contract(MULTICALL3_ABI, MULTICALL3_ADDRESS)
  }

  // ============================================================
  // 1) Fetch the latest relayers via RPC
  // ============================================================
  fetchEvents = ({ fromBlock, toBlock }, shouldRetry = false) => {
    return new Promise((resolve) => {
      if (fromBlock > toBlock) return resolve(undefined)
      this.relayerRegistry
        .getPastEvents('RelayerRegistered', { fromBlock, toBlock })
        .then((events) => resolve(events))
        .catch(() => {
          if (shouldRetry) {
            sleep(500).then(() =>
              this.fetchEvents({ fromBlock, toBlock })
                .then((events) => resolve(events))
                .catch(() => resolve(undefined))
            )
          } else {
            resolve(undefined)
          }
        })
    })
  }

  fetchLatestEventsViaRPC = async (safeBlock, currentBlock) => {
    if (currentBlock <= safeBlock) return []
    const events = await this.fetchEvents({ fromBlock: safeBlock + 1, toBlock: currentBlock }, true)
    if (!events) return []
    return events.map((e) => ({
      ensName: e.returnValues.ensName,
      relayerAddress: isAddress(e.returnValues.relayerAddress)
        ? toChecksumAddress(e.returnValues.relayerAddress)
        : e.returnValues.relayerAddress
    }))
  }

  // ============================================================
  // 2) Hybrid fetching logic: Subgraph for history + RPC for latest
  // ============================================================
  fetchRelayers = async () => {
    // Historical data: rely on the unified GraphQL service
    let historical = []
    try {
      const indexed = await fromIndex((index) => index.relayers())
      const events = indexed
        ? indexed.map((el) => ({ ...el, address: el.relayerAddress }))
        : (await graph.getAllRegisters(REGISTRY_DEPLOYED_BLOCK[1])).events
      historical = (events || []).map((el) => ({
        ensName: el.ensName,
        relayerAddress: isAddress(el.address) ? toChecksumAddress(el.address) : el.address
      }))
    } catch (err) {
      console.error('[fetchRelayers] graph service failed:', err)
    }

    // Latest data: fetch recent blocks via RPC
    let latest = []
    let currentBlock
    try {
      currentBlock = await this.provider.getBlockNumber()
      const safeBlock = Math.max(REGISTRY_DEPLOYED_BLOCK[1], currentBlock - SAFE_WINDOW_BLOCKS)
      latest = await this.fetchLatestEventsViaRPC(safeBlock, currentBlock)
    } catch (err) {
      console.error('[fetchRelayers] RPC latest window failed:', err)
    }

    let allRelayers = this.deduplicateRelayers([...historical, ...latest])

    // Fallback to IndexedDB if both sources fail
    if (!allRelayers.length) {
      try {
        const cached = await this.$indexedDB.getAll({ storeName: 'register_events' })
        if (cached && cached.length) allRelayers = this.deduplicateRelayers(cached)
      } catch (err) {
        console.error('[fetchRelayers] IndexedDB fallback failed:', err.message)
      }
    }

    if (currentBlock) {
      await this.saveEvents({
        storeName: 'register_events',
        lastSyncBlock: currentBlock,
        events: allRelayers
      })
    }
    return allRelayers
  }

  // ============================================================
  // 3) Utility methods
  // ============================================================
  deduplicateRelayers = (list) => {
    const map = new Map()
    for (const item of list) {
      if (!item || !item.ensName) continue
      const key = item.ensName.toLowerCase()
      if (!map.has(key) || (item.relayerAddress && isAddress(item.relayerAddress))) {
        map.set(key, item)
      }
    }
    return Array.from(map.values())
  }

  saveEvents = async ({ events, lastSyncBlock, storeName }) => {
    try {
      if (this.$indexedDB.isBlocked) return
      await this.$indexedDB.putItem({
        data: { blockNumber: lastSyncBlock, name: storeName },
        storeName: 'lastEvents'
      })
      if (events && events.length) {
        this.$indexedDB.createMultipleTransactions({ data: events, storeName })
      }
    } catch (err) {
      console.error(`saveEvents error: ${err.message}`)
    }
  }

  // ============================================================
  // 4) Validation logic (Max speed via Multicall3)
  // ============================================================
  filterRelayer = (acc, curr, ensSubdomainKey, relayer) => {
    const subdomainIndex = subdomains.indexOf(ensSubdomainKey)
    const records = Array.isArray(curr?.records) ? curr.records : []

    if (subdomainIndex < 0 || subdomainIndex >= MAX_RECORDS_LEN) return acc

    const mainnetSubdomain = records[0] || ''
    const hostname = records[subdomainIndex] || ''
    const isHostWithProtocol = typeof hostname === 'string' && hostname.includes('http')

    const isOwner =
      Boolean(relayer?.relayerAddress) &&
      Boolean(curr?.owner) &&
      relayer.relayerAddress.toLowerCase() === curr.owner.toLowerCase()
    const hasMinBalance = curr?.balance ? new BN(curr.balance).gte(MIN_STAKE_BALANCE) : false

    if (
      hostname &&
      isOwner &&
      mainnetSubdomain &&
      curr.isRegistered &&
      hasMinBalance &&
      !isHostWithProtocol
    ) {
      acc.push({
        hostname,
        ensName: relayer.ensName,
        stakeBalance: curr.balance,
        relayerAddress: relayer.relayerAddress
      })
    } else {
      console.warn(`${relayer.ensName} invalid:`, {
        isOwner,
        hasTXT: Boolean(hostname),
        hasMinBalance,
        isRegistered: Boolean(curr?.isRegistered),
        isHostWithoutProtocol: !isHostWithProtocol,
        isMainnetSubdomain: Boolean(mainnetSubdomain)
      })
    }
    return acc
  }

  getValidRelayers = async (relayers, ensSubdomainKey) => {
    if (!relayers || !relayers.length) return []

    const cacheKey = `${ensSubdomainKey}_${relayers.map(({ ensName }) => ensName)}`
    const cached = validRelayersCache.get(cacheKey)
    if (cached && Date.now() - cached.timestamp < VALID_RELAYERS_TTL_MS) {
      return cached.data
    }

    const relayerNameHashes = relayers.map((r) => namehash.hash(r.ensName))
    const allRelayersData = new Array(relayerNameHashes.length).fill(null)

    // Prepare Multicall3 payload. `allowFailure: true` prevents a single bad relayer from reverting the whole batch.
    const calls = relayerNameHashes.map((hash) => ({
      target: this.aggregatorAddress,
      allowFailure: true,
      callData: this.aggregator.methods.relayersData([hash], subdomains).encodeABI()
    }))

    // Process in chunks of 100. Thanks to `allowFailure`, we can bundle a large number safely.
    const CHUNK_SIZE = 100
    const chunks = []
    for (let i = 0; i < calls.length; i += CHUNK_SIZE) {
      chunks.push({ i, size: CHUNK_SIZE })
    }

    let isComplete = true
    for (const { i, size, isRetry } of chunks) {
      const chunkCalls = calls.slice(i, i + size)
      try {
        const multicallResults = await this.multicall3.methods.aggregate3(chunkCalls).call({ gas: 30000000 })

        multicallResults.forEach((entry, idx) => {
          const globalIndex = i + idx

          if (entry.success && entry.returnData && entry.returnData !== '0x') {
            try {
              // CRITICAL: Use `decodeParameters` with the full ABI to preserve nested struct field names.
              const decodedResult = this.provider.abi.decodeParameters(
                RELAYERS_DATA_ABI.outputs,
                entry.returnData
              )

              if (decodedResult && decodedResult[0] && decodedResult[0].length > 0) {
                allRelayersData[globalIndex] = decodedResult[0][0]
              }
            } catch (err) {
              console.warn(`Decode failed for ${relayers[globalIndex].ensName}:`, err.message)
            }
          } else {
            // Captured by `allowFailure` (e.g., invalid ENS or reverted call)
            console.warn(`Relayer call failed (allowFailure): ${relayers[globalIndex].ensName}`)
          }
        })
      } catch (err) {
        console.error('Multicall3 chunk failed:', err.message)
        if (isRetry) {
          isComplete = false
        } else {
          // Once more in two halves, the loop continues with them
          await sleep(500)
          const half = Math.ceil(chunkCalls.length / 2)
          chunks.push({ i, size: half, isRetry: true })
          if (half < chunkCalls.length) chunks.push({ i: i + half, size: half, isRetry: true })
        }
      }
    }

    const validRelayers = allRelayersData.reduce((acc, curr, index) => {
      if (!curr) return acc
      return this.filterRelayer(acc, curr, ensSubdomainKey, relayers[index])
    }, [])

    if (isComplete) {
      validRelayersCache.set(cacheKey, { data: validRelayers, timestamp: Date.now() })
    } else if (cached) {
      return cached.data
    }
    return validRelayers
  }

  getRelayers = async (ensSubdomainKey) => {
    const relayers = await this.fetchRelayers()
    const validRelayers = await this.getValidRelayers(relayers, ensSubdomainKey)
    return validRelayers
  }
}

export const relayerRegisterService = (provider) => new RelayerRegister(provider.eth)
