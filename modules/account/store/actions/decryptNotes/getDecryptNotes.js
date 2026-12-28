import { getErrorReason } from '@/utils'

export async function decryptNotes({ commit, dispatch }) {
  try {
    dispatch('loading/enable', { message: this.app.i18n.t('startDecryptingNotes') }, { root: true })

    const privateKey = await dispatch('getRecoveryKey', false)

    if (!privateKey) {
      return
    }

    const events = await dispatch('application/getEncryptedNotes', {}, { root: true })

    if (!events) {
      throw new Error(this.app.i18n.t('notesAreNotLoaded'))
    }

    const { transactions, statistic, unSpent } = await dispatch('_encryptFormatTx', { events, privateKey })

    const checkedTxs = await dispatch('_checkCurrentTx', transactions)

    checkedTxs.forEach((tx) => {
      commit('txHashKeeper/SAVE_TX_HASH', tx, { root: true })
    })

    dispatch('createMutation', { type: 'SET_STATISTIC', payload: { statistic } })

    return {
      unSpent,
      spent: transactions.length - unSpent,
      all: events.length ? events.length - 1 : 0
    }
  } catch (err) {
    dispatch('createMutation', {
      type: 'SET_DOMAIN_FAILED',
      payload: { key: 'decryptNotes', errorMessage: err.message }
    })
    dispatch(
      'notice/addNoticeWithInterval',
      { notice: { untranslatedTitle: getErrorReason(err, 300), type: 'danger' }, interval: 10000 },
      { root: true }
    )
  } finally {
    dispatch('loading/disable', {}, { root: true })
  }
}
