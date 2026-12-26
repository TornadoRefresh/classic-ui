import { ApolloClient, InMemoryCache, gql } from '@apollo/client/core'

import {
  GET_DEPOSITS,
  GET_STATISTIC,
  GET_REGISTERED,
  GET_WITHDRAWALS,
  GET_NOTE_ACCOUNTS,
  GET_ENCRYPTED_NOTES,
  GET_PROPOSALS,
  GET_DELEGATES,
  GET_UNDELEGATES,
  GET_VOTED
} from './queries'

const isEmptyArray = (arr) => !Array.isArray(arr) || !arr.length

const first = 1000

const APIKEY_URLS = {
  1: '6a217817dd87d33db10beed79b044a91',
  10: '6a217817dd87d33db10beed79b044a91',
  56: '6a217817dd87d33db10beed79b044a91',
  100: '6a217817dd87d33db10beed79b044a91',
  137: '6a217817dd87d33db10beed79b044a91',
  42161: '6a217817dd87d33db10beed79b044a91',
  43114: '6a217817dd87d33db10beed79b044a91',
  11155111: '6a217817dd87d33db10beed79b044a91',
  88888888: '6a217817dd87d33db10beed79b044a91'
}

function getApiKey(chainId) {
  const customApiKey = window.localStorage.getItem('graphApiKey')
  if (customApiKey) {
    return customApiKey
  }
  return APIKEY_URLS[chainId]
}

const link = ({ getContext }) => {
  const { chainId } = getContext()
  return CHAIN_GRAPH_URLS[chainId].replace('{apiKey}', getApiKey(chainId))
}

const registryLink = () => {
  return CHAIN_GRAPH_URLS[88888888].replace('{apiKey}', getApiKey(88888888))
}

const governanceLink = () => {
  const GOV_GRAPH_URL =
    'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/2Z6mFMqDdwHSvbMLS3Zy3egmrEwHXLxHaDgeAHt9NrnG'
  return GOV_GRAPH_URL.replace('{apiKey}', getApiKey(10))
}

const CHAIN_GRAPH_URLS = {
  1: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/Ec6fVMDVqXTDQZ3c4jxcyV3zBXqkdgMWfhdtCgtqn7Sh',
  10: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/GvkbnEVhLD6KArXpEzLFtSKRmspBW29ApKFqR5FjuP2P',
  56: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/CiwGzefDBZCavXRPnwarnnF8xDDoLw4boBuySomJWYnV',
  61: 'https://graph.torndao.com/subgraphs/name/tornadocash/etc-tornado-subgraph',
  100: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/F1m8vxuGatCBRvP8fPnnWUJ1oK7kfE1DGdRacqoamLjF',
  137: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/HUMgwMYNrPQpnBJgesFXyy5u6jSiJ6u5nNWQng9ayCmD',
  42161: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/8x8o6XFAqYZmiPwrJ51UxGTaZLYyW1fFtghvsEy7a1KJ',
  43114: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/CqUYVKJT9Jsyt7qnGNrf4FJNHw75ZbFGuzaJgqdaFASo',
  11155111: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/8kJGz92AYUm72wfyUoze1as3E11ynDSTZM8emiRWrRPy',
  88888888: 'https://gateway.thegraph.com/api/{apiKey}/subgraphs/id/DgKwfAbLfynpiq7fDJy59LDnVnia4Y5nYeRDBYi9qezc'
}

const defaultOptions = {
  query: {
    fetchPolicy: 'no-cache',
    errorPolicy: 'none'
  }
}

const client = new ApolloClient({
  uri: link,
  credentials: 'omit',
  cache: new InMemoryCache(),
  defaultOptions
})

const registryClient = new ApolloClient({
  uri: registryLink,
  cache: new InMemoryCache(),
  credentials: 'omit',
  defaultOptions
})

const governanceClient = new ApolloClient({
  uri: governanceLink,
  cache: new InMemoryCache(),
  credentials: 'omit',
  defaultOptions
})

async function getStatistic({ currency, amount, netId }) {
  try {
    const { data } = await client.query({
      context: {
        chainId: netId
      },
      query: gql(GET_STATISTIC),
      variables: {
        currency,
        first: 10,
        orderBy: 'index',
        orderDirection: 'desc',
        amount: String(amount)
      }
    })

    const { deposits } = data

    const events = deposits
      .map((e) => ({
        timestamp: e.timestamp,
        leafIndex: Number(e.index),
        blockNumber: Number(e.blockNumber)
      }))
      .reverse()

    return { events }
  } catch {
    return { events: [] }
  }
}

async function getAllRegisters(fromBlock) {
  try {
    return { events: await getRegisters(fromBlock) }
  } catch {
    return { events: [] }
  }
}

// Loads all pages. The events are complete up to the block before lastSyncBlock, also if a page can't be loaded
async function getAllPages(getPage, { fromBlock, ...params }) {
  let events = []

  try {
    while (true) {
      const { items, lastBlock } = await getPage({ ...params, fromBlock })

      if (items.length < first) {
        return { events: events.concat(items), lastSyncBlock: Math.max(fromBlock, lastBlock + 1) }
      }

      // The last block of a full page may continue on the next page
      const nextBlock = Number(items[items.length - 1].blockNumber)

      if (nextBlock <= fromBlock) {
        break
      }

      events = events.concat(items.filter((e) => Number(e.blockNumber) !== nextBlock))
      fromBlock = nextBlock
    }
  } catch (err) {
    console.error('Graph query has error:', err.message)
  }

  return { events, lastSyncBlock: fromBlock }
}

async function getAllDeposits(params) {
  const { events, lastSyncBlock } = await getAllPages(getDeposits, params)

  return {
    events: events.map((e) => ({
      timestamp: e.timestamp,
      commitment: e.commitment,
      leafIndex: Number(e.index),
      blockNumber: Number(e.blockNumber),
      transactionHash: e.transactionHash
    })),
    lastSyncBlock
  }
}

async function getRegisters(fromBlock) {
  const { data } = await registryClient.query({
    context: {
      chainId: 1
    },
    query: gql(GET_REGISTERED),
    variables: { first, fromBlock }
  })

  if (!data) {
    return []
  }

  return data.relayers
}

async function getDeposits({ currency, amount, fromBlock, netId }) {
  const { data } = await client.query({
    context: {
      chainId: netId
    },
    query: gql(GET_DEPOSITS),
    variables: { currency, amount: String(amount), first, fromBlock }
  })

  return { items: data.deposits, lastBlock: data._meta.block.number }
}

async function getAllWithdrawals(params) {
  const { events, lastSyncBlock } = await getAllPages(getWithdrawals, params)

  return {
    events: events.map((e) => ({
      to: e.to,
      fee: e.fee,
      timestamp: e.timestamp,
      nullifierHash: e.nullifier,
      blockNumber: Number(e.blockNumber),
      transactionHash: e.transactionHash
    })),
    lastSyncBlock
  }
}

async function getWithdrawals({ currency, amount, fromBlock, netId }) {
  const { data } = await client.query({
    context: {
      chainId: netId
    },
    query: gql(GET_WITHDRAWALS),
    variables: { currency, amount: String(amount), fromBlock, first }
  })

  return { items: data.withdrawals, lastBlock: data._meta.block.number }
}

async function getNoteAccounts({ address, netId }) {
  try {
    const { data } = await client.query({
      context: {
        chainId: netId
      },
      query: gql(GET_NOTE_ACCOUNTS),
      variables: { address }
    })

    return {
      lastSyncBlock: data._meta.block.number,
      events: data.noteAccounts
    }
  } catch {
    return {
      lastSyncBlock: '',
      events: []
    }
  }
}

async function getAllEncryptedNotes(params) {
  const { events, lastSyncBlock } = await getAllPages(getEncryptedNotes, params)

  return {
    events: events.map((e) => ({
      txHash: e.transactionHash,
      encryptedNote: e.encryptedNote,
      transactionHash: e.transactionHash,
      blockNumber: Number(e.blockNumber)
    })),
    lastSyncBlock
  }
}

async function getEncryptedNotes({ fromBlock, netId }) {
  const { data } = await client.query({
    context: {
      chainId: netId
    },
    query: gql(GET_ENCRYPTED_NOTES),
    variables: { fromBlock, first }
  })

  return { items: data.encryptedNotes, lastBlock: data._meta.block.number }
}

async function queryProposals({ first, skip }) {
  const { data } = await governanceClient.query({
    query: gql(GET_PROPOSALS),
    variables: { first, skip }
  })

  if (!data) {
    return []
  }

  return data.proposals
}

async function getProposalCreateds() {
  try {
    let proposals = []

    while (true) {
      const result = await queryProposals({ first, skip: proposals.length })

      if (isEmptyArray(result)) {
        break
      }

      if (result.length < first) {
        proposals = proposals.concat(result)
        break
      }

      proposals = proposals.concat(result)
    }

    if (!proposals) {
      return []
    }

    return proposals.map((p) => ({
      proposalId: p.proposalId,
      proposer: p.proposer,
      target: p.target,
      startTime: p.startTime,
      endTime: p.endTime,
      description: p.description,
      blockNumber: Number(p.blockNumber),
      transactionHash: p.transactionHash,
      executed: p.executed
    }))
  } catch {
    return []
  }
}

async function getProposalVotes({ proposalId, fromBlock }) {
  try {
    let votes = []

    while (true) {
      const result = await queryProposalVotes({ proposalId, fromBlock, skip: votes.length })

      if (isEmptyArray(result)) {
        break
      }

      if (result.length < first) {
        votes = votes.concat(result)
        break
      }

      votes = votes.concat(result)
    }

    return votes
  } catch {
    return []
  }
}

async function queryProposalVotes({ proposalId, fromBlock, skip }) {
  const { data } = await governanceClient.query({
    query: gql(GET_VOTED),
    variables: { proposalId, first, skip, fromBlock }
  })

  if (!data) {
    return []
  }

  return data.votes
}

async function getDelegators({ delegatee }) {
  try {
    const [{ data: delegated }, { data: undelegated }] = await Promise.all([
      governanceClient.query({
        query: gql(GET_DELEGATES),
        variables: { delegatee }
      }),
      governanceClient.query({
        query: gql(GET_UNDELEGATES),
        variables: { delegatee }
      })
    ])

    const allEvents = [
      ...(delegated?.delegates || []).map(({ account, blockNumber }) => ({
        account,
        blockNumber: Number(blockNumber),
        type: 'delegate'
      })),
      ...(undelegated?.undelegates || []).map(({ account, blockNumber }) => ({
        account,
        blockNumber: Number(blockNumber),
        type: 'undelegate'
      }))
    ].sort((a, b) => b.blockNumber - a.blockNumber)

    const latestEvents = new Map()

    for (const { account, type } of allEvents) {
      if (!latestEvents.has(account)) {
        latestEvents.set(account, type)
      }
    }

    return [...latestEvents.entries()].filter(([, type]) => type === 'delegate').map(([account]) => account)
  } catch {
    return []
  }
}

export default {
  getDeposits,
  getStatistic,
  getAllDeposits,
  getWithdrawals,
  getNoteAccounts,
  getAllRegisters,
  getAllWithdrawals,
  getAllEncryptedNotes,
  getProposalCreateds,
  getProposalVotes,
  getDelegators
}
