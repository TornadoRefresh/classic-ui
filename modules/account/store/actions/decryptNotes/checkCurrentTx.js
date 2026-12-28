export function _checkCurrentTx({ rootGetters }, transactions) {
  const currentTransactions = rootGetters['txHashKeeper/allTxsHash']
  const savedCommitments = rootGetters['txHashKeeper/allTxs'].map((tx) => tx.commitmentHex).filter(Boolean)
  const newTransactions = transactions.filter(
    (event) => !currentTransactions.includes(event.txHash) && !savedCommitments.includes(event.commitmentHex)
  )

  return newTransactions
}
