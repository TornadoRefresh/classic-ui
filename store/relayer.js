/* eslint-disable no-console */
import Web3 from 'web3'
import BN from 'bignumber.js'
import namehash from 'eth-ens-namehash'

import { eventsType, httpConfig } from '@/constants'
import { schema, relayerRegisterService } from '@/services'
import { createChainIdState, getErrorReason, parseNote, parseSemanticVersion, sleep } from '@/utils'

import ENSABI from '@/abis/ENS.abi.json'
import networkConfig from '@/networkConfig'

const JOB_TIMEOUT = 15 * 60 * 1000 // how long one page watches a withdrawal
const PENDING_TIME = 5 * 60 // seconds, a transaction that isn't in the events yet can be pending
const JOB_LIFETIME = 24 * 60 * 60 // seconds, an unknown result is checked again when the UI is opened within this time
const MAX_FAILED_REQUESTS = 5 // in a row, then the relayer counts as lost

const getAxios = () => {
  return import('axios')
}

const calculateScore = ({ stakeBalance, tornadoServiceFee }, minFee = 0.33, maxFee = 0.53) => {
  if (tornadoServiceFee < minFee) {
    tornadoServiceFee = minFee
  } else if (tornadoServiceFee >= maxFee) {
    return new BN(0)
  }

  const serviceFeeCoefficient = (tornadoServiceFee - minFee) ** 2
  const feeDiffCoefficient = 1 / (maxFee - minFee) ** 2
  const coefficientsMultiplier = 1 - feeDiffCoefficient * serviceFeeCoefficient

  return new BN(stakeBalance).multipliedBy(coefficientsMultiplier)
}

const getWeightRandom = (weightsScores, random) => {
  for (let i = 0; i < weightsScores.length; i++) {
    if (random.isLessThan(weightsScores[i])) {
      return i
    }
    random = random.minus(weightsScores[i])
  }
  return Math.floor(Math.random() * weightsScores.length)
}

const pickWeightedRandomRelayer = (items, netId) => {
  let minFee, maxFee

  if (netId !== 1) {
    minFee = 0.01
    maxFee = 0.3
  }

  const weightsScores = items.map((el) => calculateScore(el, minFee, maxFee))
  const totalWeight = weightsScores.reduce((acc, curr) => {
    return (acc = acc.plus(curr))
  }, new BN('0'))

  const random = totalWeight.multipliedBy(Math.random())
  const weightRandomIndex = getWeightRandom(weightsScores, random)

  return items[weightRandomIndex]
}

const initialJobsState = createChainIdState({
  tornado: {}
})

// Number of the latest relayer pick, an older one must not replace its result
let lastPick = 0

export const state = () => {
  return {
    prices: {
      dai: '6700000000000000'
    },
    selectedRelayer: {
      url: '',
      name: '',
      stakeBalance: 0,
      tornadoServiceFee: 0.05,
      address: null,
      ethPrices: {
        torn: '1'
      }
    },
    isLoadingRelayers: false,
    validRelayers: [],
    jobs: initialJobsState
  }
}

export const getters = {
  ethProvider: (state, getters, rootState) => {
    const { url } = rootState.settings.netId1.rpc
    const httpProvider = new Web3.providers.HttpProvider(url, httpConfig)

    return new Web3(httpProvider)
  },
  jobs: (state, getters, rootState, rootGetters) => (type) => {
    const netId = rootGetters['metamask/netId']
    const jobsToRender = Object.entries(state.jobs[`netId${netId}`][type])
      .reverse()
      .map(
        ([
          id,
          {
            action,
            relayerUrl,
            amount,
            currency,
            fee,
            timestamp,
            txHash,
            confirmations,
            status,
            failedReason,
            note
          }
        ]) => {
          return {
            id,
            action,
            relayerUrl,
            amount,
            currency,
            fee,
            timestamp,
            txHash,
            confirmations,
            status,
            failedReason,
            note
          }
        }
      )
    return jobsToRender
  }
}

export const mutations = {
  SET_SELECTED_RELAYER(state, payload) {
    this._vm.$set(state, 'selectedRelayer', payload)
  },
  SAVE_VALIDATED_RELAYERS(state, relayers) {
    state.validRelayers = relayers
  },
  SAVE_JOB(
    state,
    {
      id,
      netId,
      type,
      action,
      relayerUrl,
      amount,
      currency,
      fee,
      commitmentHex,
      timestamp,
      note,
      accountAfter,
      account
    }
  ) {
    this._vm.$set(state.jobs[`netId${netId}`][type], id, {
      action,
      relayerUrl,
      amount,
      currency,
      fee,
      commitmentHex,
      timestamp,
      note,
      accountAfter,
      account
    })
  },
  UPDATE_JOB(state, { id, netId, type, txHash, confirmations, status, failedReason }) {
    const job = state.jobs[`netId${netId}`][type][id]
    this._vm.$set(state.jobs[`netId${netId}`][type], id, {
      ...job,
      txHash,
      confirmations,
      status,
      failedReason
    })
  },
  DELETE_JOB(state, { id, netId, type }) {
    this._vm.$delete(state.jobs[`netId${netId}`][type], id)
  },
  SET_IS_LOADING_RELAYERS(state, isLoadingRelayers) {
    state.isLoadingRelayers = isLoadingRelayers
  }
}

export const actions = {
  async askRelayerStatus(
    { rootState, dispatch, rootGetters },
    { hostname, relayerAddress, stakeBalance, ensName }
  ) {
    try {
      const axios = await getAxios()

      if (!hostname.endsWith('/')) {
        hostname += '/'
      }

      const url = `${window.location.protocol}//${hostname}`
      const reqConfig = {
        headers: {
          'Content-Type': 'application/json, application/x-www-form-urlencoded'
        },
        timeout: 10000
      }
      const response = await axios.get(`${url}status`, reqConfig).catch(() => {
        throw new Error(this.app.i18n.t('canNotFetchStatusFromTheRelayer'))
      })

      if (Number(response.data.currentQueue) > 5) {
        throw new Error(this.app.i18n.t('withdrawalQueueIsOverloaded'))
      }

      const netId = Number(rootGetters['metamask/netId'])

      if (Number(response.data.netId) !== netId) {
        throw new Error(this.app.i18n.t('thisRelayerServesADifferentNetwork'))
      }

      const validate = schema.getRelayerValidateFunction(netId)

      // check rewardAccount === relayerAddress for TORN burn, custom relayer - exception
      if (netId === 1 && relayerAddress && response.data.rewardAccount !== relayerAddress) {
        throw new Error('The Relayer reward address must match registered address')
      }

      const isValid = validate(response.data)
      if (!isValid) {
        console.error('askRelayerStatus', ensName, validate?.errors)

        throw new Error(this.app.i18n.t('canNotFetchStatusFromTheRelayer'))
      }

      const isRelayerUpdated = () => {
        const relayerVersion = response.data.version

        const { major, minor, patch, prerelease } = parseSemanticVersion(relayerVersion)
        // Save backwards compatibility with V4 relayers for Ethereum Mainnet
        const requiredMajor = netId === 1 ? '4' : '5'
        const isUpdatedMajor = major === requiredMajor

        if (prerelease) return false
        return isUpdatedMajor && (Number(minor) > 1 || Number(patch) >= 5 || netId !== 1) // Patch checking - also backwards compatibility for Mainnet
      }

      if (!isRelayerUpdated()) {
        throw new Error('Outdated version.')
      }

      return {
        isValid,
        realUrl: url,
        stakeBalance,
        name: ensName,
        relayerAddress,
        netId: response.data.netId,
        version: response.data.version,
        ethPrices: response.data.ethPrices,
        address: response.data.rewardAccount,
        currentQueue: response.data.currentQueue,
        tornadoServiceFee: response.data.tornadoServiceFee
      }
    } catch (e) {
      console.error('askRelayerStatus', ensName, e.message)
      return { isValid: false, error: e.message }
    }
  },
  async observeRelayer({ dispatch }, { relayer }) {
    const result = await dispatch('askRelayerStatus', relayer)

    return result
  },
  async pickRandomRelayer({ state, rootState, rootGetters, commit, dispatch, getters }) {
    const netId = rootGetters['metamask/netId']
    const { ensSubdomainKey } = rootGetters['metamask/networkConfig']

    const pick = ++lastPick

    commit('SET_IS_LOADING_RELAYERS', true)
    if (state.validRelayers.some((relayer) => Number(relayer.netId) !== Number(netId))) {
      commit('SAVE_VALIDATED_RELAYERS', [])
    }
    if (state.selectedRelayer.isChosen && Number(state.selectedRelayer.netId) !== Number(netId)) {
      commit('SET_SELECTED_RELAYER', { ...state.selectedRelayer, isChosen: false })
    }

    try {
      const registeredRelayers = await relayerRegisterService(getters.ethProvider).getRelayers(
        ensSubdomainKey
      )

      const requests = []
      for (const registeredRelayer of registeredRelayers) {
        requests.push(dispatch('observeRelayer', { relayer: registeredRelayer }))
      }
      let statuses = await Promise.all(requests)
      if (pick !== lastPick) return

      // Filter out invalid and duplicate relayers
      statuses = Object.values(
        statuses
          .filter((item) => item.isValid)
          .reduce((statuses, item) => {
            statuses[item.name] = item // Filter duplicates by relayer's ENS
            return statuses
          }, {})
      ).sort((a, b) => new BN(b.stakeBalance).comparedTo(new BN(a.stakeBalance))) // sort by relayer's stakeBalance
      // const validRelayerENSnames = statuses.map((relayer) => relayer.name)
      if (statuses.length) commit('SAVE_VALIDATED_RELAYERS', statuses) // else the last list is kept
      console.log('filtered statuses ', statuses)

      // The user's own choice is never replaced, only its fee can be new
      const { isChosen, name: chosenName } = state.selectedRelayer
      const chosenRelayer = isChosen && statuses.find((relayer) => relayer.name === chosenName)
      if (isChosen && !chosenRelayer) return

      const { name, realUrl, address, ethPrices, stakeBalance, tornadoServiceFee, version } =
        chosenRelayer || pickWeightedRandomRelayer(statuses, netId)

      console.log('Selected relayer', name, tornadoServiceFee)
      commit('SET_SELECTED_RELAYER', {
        name,
        address,
        ethPrices,
        url: realUrl,
        stakeBalance,
        tornadoServiceFee,
        version,
        isChosen: Boolean(chosenRelayer),
        netId
      })
      if (rootState.application.withdrawNote) {
        dispatch('fees/calculateWithdrawalFeeViaRelayer', {}, { root: true }).catch((err) =>
          console.error('calculateWithdrawalFeeViaRelayer', err.message)
        )
      }
    } catch (err) {
      console.error('Method pickRandomRelayer has not picked relayer', err.message)
      if (pick !== lastPick) return
      dispatch(
        'notice/addNotice',
        {
          notice: {
            untranslatedTitle: 'Failed to fetch relayers',
            type: 'warning'
          },
          interval: 1500
        },
        { root: true }
      )
    } finally {
      if (pick === lastPick) commit('SET_IS_LOADING_RELAYERS', false)
    }
  },
  async getKnownRelayerData({ rootGetters, getters }, { relayerAddress, name }) {
    const { ensSubdomainKey } = rootGetters['metamask/networkConfig']

    const [validRelayer] = await relayerRegisterService(getters.ethProvider).getValidRelayers(
      [{ relayerAddress, ensName: name.replace(`${ensSubdomainKey}.`, '') }],
      ensSubdomainKey
    )
    console.warn('validRelayer', validRelayer)
    return validRelayer
  },
  async getCustomRelayerData({ rootState, state, getters, rootGetters, dispatch }, { url, name }) {
    const provider = getters.ethProvider.eth

    const PROTOCOL_REGEXP = /^(http(s?))/
    if (!PROTOCOL_REGEXP.test(url)) {
      if (url.endsWith('.onion')) {
        url = `http://${url}`
      } else {
        url = `https://${url}`
      }
    }

    const urlParser = new URL(url)
    urlParser.href = url
    let ensName = name

    if (urlParser.hostname.endsWith('.eth')) {
      ensName = urlParser.hostname
      let resolverInstance = await provider.ens.getResolver(ensName)

      if (new BN(resolverInstance._address).isZero()) {
        throw new Error('missingENSSubdomain')
      }
      resolverInstance = new provider.Contract(ENSABI, resolverInstance._address)

      const ensNameHash = namehash.hash(ensName)
      const hostname = await resolverInstance.methods.text(ensNameHash, 'url').call()

      if (!hostname) {
        throw new Error('canNotFetchStatusFromTheRelayer')
      }
      urlParser.host = hostname
    }

    const hostname = urlParser.host

    return { hostname, ensName, stakeBalance: 0 }
  },
  async getRelayerData({ state, dispatch }, { url, name }) {
    const knownRelayer = state.validRelayers.find((el) => el.name === name)

    if (knownRelayer) {
      const knownRelayerData = await dispatch('getKnownRelayerData', knownRelayer)
      if (!knownRelayerData) {
        throw new Error('canNotFetchStatusFromTheRelayer')
      }
      return knownRelayerData
    }

    const customRelayerData = await dispatch('getCustomRelayerData', { url, name })
    return customRelayerData
  },
  async setupRelayer({ commit, rootState, dispatch }, { url, name }) {
    try {
      const relayerData = await dispatch('getRelayerData', { url, name })

      const { error, isValid, realUrl, address, ethPrices, tornadoServiceFee, version } = await dispatch(
        'askRelayerStatus',
        relayerData
      )

      if (!isValid) {
        return { error, isValid: false }
      }

      return {
        isValid,
        name,
        url: realUrl || '',
        address: address || '',
        version,
        tornadoServiceFee: tornadoServiceFee || 0.0,
        ethPrices: ethPrices || { torn: '1' }
      }
    } catch (err) {
      return {
        isValid: false,
        error: this.app.i18n.t(err.message)
      }
    }
  },
  async relayTornadoWithdraw({ state, commit, dispatch, rootState }, { note }) {
    const { currency, netId, amount, commitmentHex } = parseNote(note)

    const config = networkConfig[`netId${netId}`]
    const contract = config.tokens[currency].instanceAddress[amount]
    let refusal
    let isTimedOut = false

    try {
      const { proof, args } = rootState.application.notes[note]
      const message = {
        args,
        proof,
        contract
      }

      dispatch(
        'loading/changeText',
        { message: this.app.i18n.t('relayerIsNowSendingYourTransaction') },
        { root: true }
      )

      const request = fetch(state.selectedRelayer.url + 'v1/tornadoWithdraw', {
        method: 'POST',
        mode: 'cors',
        cache: 'no-cache',
        headers: {
          'Content-Type': 'application/json'
        },
        redirect: 'error',
        body: JSON.stringify(message)
      })
      const timeout = sleep(60000).then(() => {
        isTimedOut = true
        throw new Error('Relayer has not answered in time')
      })
      const response = await Promise.race([request, timeout])

      if (response.status === 400) {
        const { error } = await response.json()
        refusal = getErrorReason(error)
        throw new Error(refusal)
      }

      if (response.status === 200) {
        const { id } = await response.json()
        const timestamp = Math.round(new Date().getTime() / 1000)
        commit('SAVE_JOB', {
          id,
          netId,
          type: 'tornado',
          action: 'Deposit',
          relayerUrl: state.selectedRelayer.url,
          commitmentHex,
          amount,
          currency,
          timestamp,
          note
        })

        dispatch('runJobWatcherWithNotifications', { id, type: 'tornado', netId })
      } else {
        refusal = `HTTP ${response.status}`
        throw new Error(refusal)
      }
    } catch (e) {
      console.error('relayTornadoWithdraw', e)
      const { name, url } = state.selectedRelayer
      const relayerName = name === 'custom' ? url : name
      throw new Error(
        refusal
          ? this.app.i18n.t('relayerRefusal', { relayerName, reason: refusal })
          : this.app.i18n.t(isTimedOut ? 'relayRequestTimeout' : 'relayRequestFailed', { relayerName })
      )
    }
  },
  async runJobWatcherWithNotifications({ dispatch, state }, { routerLink, id, netId, type }) {
    const { amount, currency, relayerUrl } = state.jobs[`netId${netId}`][type][id]
    const noticeId = await dispatch(
      'notice/addNotice',
      {
        notice: {
          title: {
            path: 'withdrawing',
            amount,
            currency
          },
          type: 'loading',
          routerLink
        }
      },
      { root: true }
    )

    try {
      const isConfirmed = await dispatch('runJobWatcher', { id, netId, type, noticeId })
      if (isConfirmed) {
        dispatch('deleteJob', { id, netId, type })
      } else if (!state.jobs[`netId${netId}`][type][id]) {
        dispatch('notice/deleteNotice', { id: noticeId }, { root: true })
      }
    } catch (err) {
      dispatch(
        'notice/updateNotice',
        {
          id: noticeId,
          notice: {
            title: 'transactionFailed',
            type: 'danger',
            routerLink: undefined
          }
        },
        { root: true }
      )
      dispatch(
        'notice/addNoticeWithInterval',
        {
          notice: {
            untranslatedTitle: this.app.i18n.t('relayerRefusal', {
              relayerName: relayerUrl,
              reason: getErrorReason(err)
            }),
            type: 'danger'
          },
          interval: 10000
        },
        { root: true }
      )
    }
  },
  deleteJob({ state, dispatch, commit }, { id, netId, type }) {
    const { amount, currency, action, fee, txHash, note } = state.jobs[`netId${netId}`][type][id]

    commit('DELETE_JOB', { id, netId, type })

    dispatch(
      'txHashKeeper/updateDeposit',
      { amount, currency, netId, type, action, note, txHash, fee },
      { root: true }
    )
  },
  // Looks for the withdrawal in the events, the relayer isn't trusted. RPC must not learn the note or the transaction,
  // so it isn't asked for them. Returns the hash if the note is spent, false if the withdrawal hasn't happened,
  // and undefined if it can't be told yet
  async getWithdrawalTxHash({ state, rootState, dispatch }, { id, netId, type }) {
    try {
      const { note, txHash, timestamp } = state.jobs[`netId${netId}`][type][id]
      const parsedNote = parseNote(note)

      // Events are loaded from the RPC of the selected network
      if (Number(rootState.metamask.netId) !== Number(netId)) {
        return
      }

      const event = await dispatch(
        'application/loadEvent',
        {
          note: parsedNote,
          type: eventsType.WITHDRAWAL,
          eventName: 'nullifierHash',
          eventToFind: parsedNote.nullifierHex
        },
        { root: true }
      )
      if (event) {
        return event.transactionHash
      }

      const isPending = txHash && Date.now() / 1000 - timestamp < PENDING_TIME
      return isPending ? undefined : false
    } catch (err) {
      console.error('getWithdrawalTxHash', err.message)
    }
  },
  getJobStatus({ state }, { id, netId, type }) {
    const { relayerUrl } = state.jobs[`netId${netId}`][type][id]
    const request = fetch(`${relayerUrl}v1/jobs/${id}`, {
      method: 'GET',
      mode: 'cors',
      cache: 'no-cache',
      headers: {
        'Content-Type': 'application/json'
      },
      redirect: 'error'
    }).then((response) => {
      if (response.status !== 200) {
        throw new Error(`Relayer has answered with ${response.status}`)
      }
      return response.json()
    })
    const timeout = sleep(10000).then(() => {
      throw new Error('Relayer has not answered in time')
    })

    return Promise.race([request, timeout])
  },
  // Returns true if the withdrawal is confirmed on-chain, false if its result is still unknown
  async runJobWatcher({ state, commit, dispatch }, { id, netId, type, noticeId }) {
    const { amount, currency } = state.jobs[`netId${netId}`][type][id]
    const deadline = Date.now() + JOB_TIMEOUT
    let failedRequests = 0
    let shownResult

    const showResult = (path, notice, interval) => {
      if (shownResult === path) return
      shownResult = path
      dispatch(
        'notice/updateNotice',
        { id: noticeId, notice: { title: { path, amount, currency }, ...notice }, interval },
        { root: true }
      )
    }

    // The user can remove the job while its result is unknown
    while (state.jobs[`netId${netId}`][type][id]) {
      let job = {}
      try {
        job = await dispatch('getJobStatus', { id, netId, type })
        if (!state.jobs[`netId${netId}`][type][id]) return false
        const { txHash, confirmations, status, failedReason } = job
        commit('UPDATE_JOB', { id, netId, type, txHash, confirmations, status, failedReason })
        failedRequests = 0
      } catch (err) {
        console.error('getJobStatus', err.message)
        failedRequests++
      }

      const isFailed = job.status === 'FAILED'
      const isLost = failedRequests >= MAX_FAILED_REQUESTS
      const isExpired = Date.now() > deadline
      const isLastCheck = job.status === 'CONFIRMED' || isFailed || isLost || isExpired

      if (isLastCheck || (Number(job.confirmations) > 0 && shownResult !== 'withdrawnValue')) {
        const txHash = await dispatch('getWithdrawalTxHash', { id, netId, type })
        if (!state.jobs[`netId${netId}`][type][id]) return false

        if (txHash) {
          showResult('withdrawnValue', { type: 'success', txHash }, 10000)
          if (isLastCheck) {
            commit('UPDATE_JOB', { ...job, id, netId, type, txHash })
            return true
          }
        } else if (isFailed && txHash === false) {
          commit('DELETE_JOB', { id, netId, type })
          throw new Error(job.failedReason || this.app.i18n.t('unknownError'))
        } else if (isFailed || isLost || isExpired) {
          showResult('withdrawalUnknown', { type: 'warning' })
        }
      }

      if (isExpired) {
        const { txHash } = state.jobs[`netId${netId}`][type][id]
        commit('UPDATE_JOB', { id, netId, type, txHash, status: 'UNKNOWN' })
        return false
      }
      await sleep(isLost || isFailed ? 15000 : 3000)
    }
    return false
  },
  runAllJobs({ state, commit, dispatch, rootState }) {
    const netId = rootState.metamask.netId
    const jobs = state.jobs[`netId${netId}`]

    for (const type in jobs) {
      for (const [id, { timestamp }] of Object.entries(jobs[type])) {
        const job = { id, netId, type }
        if (Date.now() / 1000 - timestamp > JOB_LIFETIME) {
          commit('DELETE_JOB', job)
        } else {
          dispatch('runJobWatcherWithNotifications', job)
        }
      }
    }
  }
}
