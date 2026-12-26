import { graph, scanLogs, fromIndex } from '@/services'
import networkConfig from '@/networkConfig'

function createMutation({ commit, rootState }, { type, payload }) {
  const { netId } = rootState.metamask

  commit(type, { ...payload, netId })
}

function clearState({ dispatch }, { key }) {
  dispatch('createMutation', {
    type: 'CLEAR_STATE',
    payload: { key }
  })
}

async function getEventsFromBlockPart({ echoContract, address, currentBlockNumber, netId }) {
  try {
    const accounts = Number(netId) === 1 && (await fromIndex((index) => index.noteAccounts()))

    if (accounts) {
      return accounts.filter((account) => account.address === address.toLowerCase())
    }

    const { events: graphEvents, lastSyncBlock } = await graph.getNoteAccounts({ address, netId })

    if (graphEvents.length) {
      return graphEvents
    }

    let { NOTE_ACCOUNT_BLOCK: fromBlock } = networkConfig[`netId${netId}`].constants
    if (lastSyncBlock) {
      fromBlock = lastSyncBlock
    }

    const logs = await scanLogs({
      fromBlock,
      currentBlock: currentBlockNumber,
      blockRange: Number(netId) === 56 ? 4950 : Infinity, // the logs of one address
      getLogs: (range) => echoContract.getEvents({ ...range, address })
    })

    if (!logs.isComplete) {
      throw new Error('Failed to load all events')
    }

    return logs.events.map((event) => ({
      address: event.returnValues.who,
      encryptedAccount: event.returnValues.data
    }))
  } catch (err) {
    console.log(`getEventsFromBlock has error: ${err.message}`)
    return false
  }
}

export { clearState, createMutation, getEventsFromBlockPart }
