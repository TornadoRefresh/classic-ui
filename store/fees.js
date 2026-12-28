/* eslint-disable no-console */
import { toWei, fromWei, toBN } from 'web3-utils'
import { TornadoFeeOracleV4, TornadoFeeOracleV5 } from '@tornado/tornado-oracles'
import { defaultWithdrawalGasLimit } from '@tornado/tornado-oracles/lib/config'

import { parseSemanticVersion } from '@/utils'

// Glamsterdam (EIP-8037): Mainnet gas of a withdrawal to a never-used address (same table as the relayer)
const mainnetGas = { eth: 800000, dai: 950000, usdc: 950000, usdt: 950000, wbtc: 1100000, cdai: 1450000 }
const oldMainnetGas = 550000 // relayers before 4.1.7

const isRelayerBefore = (version, oldestPatch) => {
  if (!version) return false
  const { minor, patch } = parseSemanticVersion(version)
  return Number(minor) < 1 || (Number(minor) === 1 && Number(patch) < oldestPatch)
}

const createMainnetOracle = (rpcUrl, gasPrices) => {
  const oracle = new TornadoFeeOracleV4(1, rpcUrl, gasPrices)
  // Only the RPC of the user is asked. A quote fails without its gas price: the defaults are far too high
  oracle.oracle.legacy.gasPrices = () => {
    throw new Error('RPC has not sent the gas price')
  }
  oracle.getGasPriceParams = (speed, bumpPercent = 0) => oracle.oracle.getTxGasParams({ bumpPercent })
  return oracle
}

// Number of the latest relayer fee quote. Only the latest quote is saved: the gas above is set per quote
let lastQuote = 0

// The relayer pays the ETH purchase out and checks the fee with its own token price, which can differ a bit
export const withPurchaseMargin = (value) =>
  toBN(value)
    .mul(toBN(101))
    .div(toBN(100))

export const state = () => {
  return {
    gasPriceParams: { gasPrice: toWei(toBN(50), 'gwei') },
    withdrawalNetworkFee: toBN(0),
    withdrawalGasPrice: null,
    withdrawalFeeViaRelayer: toBN(0)
  }
}

export const getters = {
  oracle: (state, getters, rootState, rootGetters) => {
    const netId = Number(rootGetters['metamask/netId'])
    const { url: rpcUrl } = rootState.settings[`netId${netId}`].rpc
    const { gasPrices } = rootGetters['metamask/networkConfig']

    // Return old oracle for backwards compatibility, if chain is ETH Mainnet
    if (netId === 1) {
      const oracle = createMainnetOracle(rpcUrl, gasPrices)
      // Tip floor 0.05 gwei instead of the 3 gwei default of @tornado/gas-price-oracle
      oracle.oracle.eip1559.configuration.minPriority = 0.05
      return oracle
    }
    return new TornadoFeeOracleV5(netId, rpcUrl, gasPrices)
  },
  relayerOracle: (state, getters, rootState, rootGetters) => (version) => {
    const netId = Number(rootGetters['metamask/netId'])
    // Mainnet relayers before 4.1.8 check the fee with the 3 gwei tip floor
    if (netId === 1 && isRelayerBefore(version, 8)) {
      const { gasPrices } = rootGetters['metamask/networkConfig']
      return createMainnetOracle(rootState.settings.netId1.rpc.url, gasPrices)
    }
    return getters.oracle
  },
  getGasPriceParams: (state) => {
    return state.gasPriceParams
  },
  gasPrice: (state, getters) => {
    const { gasPrice, maxFeePerGas } = getters.getGasPriceParams
    return maxFeePerGas || gasPrice
  },
  gasPriceInGwei: (state, getters) => {
    return fromWei(getters.gasPrice, 'gwei')
  },
  // Gas price of the relayer quote
  withdrawalGasPriceInGwei: (state, getters) => {
    return state.withdrawalGasPrice ? fromWei(state.withdrawalGasPrice, 'gwei') : getters.gasPriceInGwei
  }
}

export const mutations = {
  SAVE_GAS_PARAMS(state, payload) {
    state.gasPriceParams = payload
  },
  SAVE_WITHDRAWAL_NETWORK_FEE(state, { gasFee, gasPrice }) {
    state.withdrawalNetworkFee = gasFee
    state.withdrawalGasPrice = gasPrice
  },
  SAVE_WITHDRAWAL_FEE_VIA_RELAYER(state, fee) {
    state.withdrawalFeeViaRelayer = fee
  }
}

export const actions = {
  async fetchGasPrice({ getters, dispatch, commit, rootGetters }) {
    const { pollInterval } = rootGetters['metamask/networkConfig']

    try {
      const gasPriceParams = await getters.oracle.getGasPriceParams()
      commit('SAVE_GAS_PARAMS', gasPriceParams)
    } catch (e) {
      console.error('fetchGasPrice', e)
      dispatch('setDefaultGasPrice') // not the old one, on Mainnet the wallet sets the fees then
    } finally {
      setTimeout(() => dispatch('fetchGasPrice'), 2000 * pollInterval)
    }
  },
  setDefaultGasPrice({ commit, rootGetters }) {
    const { gasPrices } = rootGetters['metamask/networkConfig']
    commit('SAVE_GAS_PARAMS', { gasPrice: toWei(gasPrices?.fast?.toFixed(9) || 0, 'gwei') })
  },
  async calculateWithdrawalNetworkFee({ getters, commit, rootGetters }, { tx, version }) {
    const quote = lastQuote
    const isMainnet = Number(rootGetters['metamask/netId']) === 1
    const gasFee = toBN(await getters.relayerOracle(version).getGas(tx, 'user_withdrawal'))

    if (quote === lastQuote) {
      const gasPrice = isMainnet && gasFee.div(toBN(defaultWithdrawalGasLimit[1]))
      commit('SAVE_WITHDRAWAL_NETWORK_FEE', { gasFee, gasPrice })
    }
  },
  async calculateWithdrawalFeeViaRelayer(
    { dispatch, getters, commit, rootGetters, rootState },
    { tx, isNewNote, relayer }
  ) {
    const { currency, amount } = rootState.application.selectedStatistic
    const nativeCurrency = rootGetters['metamask/nativeCurrency']
    const { decimals } = rootGetters['metamask/networkConfig'].tokens[currency]

    if (isNewNote && currency !== nativeCurrency)
      await dispatch('application/setDefaultEthToReceive', { currency }, { root: true })

    // The settings show the quote of a relayer that isn't saved yet
    const { tornadoServiceFee: feePercent, version } = relayer || rootState.relayer.selectedRelayer
    const quote = ++lastQuote
    if (Number(rootGetters['metamask/netId']) === 1)
      defaultWithdrawalGasLimit[1] = isRelayerBefore(version, 7)
        ? oldMainnetGas
        : mainnetGas[currency.toLowerCase()]

    await dispatch('calculateWithdrawalNetworkFee', { tx, version })

    const oracle = getters.relayerOracle(version)
    const withdrawalFee = await oracle.calculateWithdrawalFeeViaRelayer(
      'user_withdrawal',
      tx,
      feePercent,
      currency.toLowerCase(),
      amount,
      decimals,
      withPurchaseMargin(rootState.application.ethToReceive || 0).toString(),
      rootState.price.prices[currency.toLowerCase()]
    )

    if (quote === lastQuote) commit('SAVE_WITHDRAWAL_FEE_VIA_RELAYER', toBN(withdrawalFee))
  }
}
