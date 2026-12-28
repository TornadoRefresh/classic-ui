<template>
  <div class="modal-card box box-modal">
    <header class="box-modal-header is-spaced">
      <div class="box-modal-title">{{ $t('withdrawalConfirmation') }}</div>
      <button type="button" class="delete" @click="$emit('close')" />
    </header>
    <div class="note" data-test="withdrawal_confirmation_text">
      {{ $t('yourZkSnarkProofHasBeenSuccesfullyGenerated') }}
    </div>
    <div class="withdraw-data" data-test="withdrawal_details">
      <div class="withdraw-data-item">
        {{ $t('recipientAddress') }}
        <span class="is-address">{{ signed.recipient }}</span>
      </div>
      <template v-if="withdrawType === 'relayer'">
        <div class="withdraw-data-item">
          {{ $t('relayer') }}
          <span>{{ selectedRelayer.name === 'custom' ? selectedRelayer.url : selectedRelayer.name }}</span>
        </div>
        <div class="withdraw-data-item">
          {{ $t('totalFee') }}
          <span>{{ toDecimals(signed.fee, decimals, 6) }} {{ getSymbol(parsedNote.currency) }}</span>
        </div>
      </template>
      <div class="withdraw-data-item">
        {{ $t('tokensToReceive') }}
        <span>{{ toDecimals(received, decimals, 6) }} {{ getSymbol(parsedNote.currency) }}</span>
      </div>
      <div v-if="!signed.refund.isZero()" class="withdraw-data-item">
        <span class="is-alone">{{ fromWei(signed.refund) }} {{ nativeSymbol }}</span>
      </div>
    </div>
    <p v-if="!isExpected" class="help is-warning" data-test="withdrawal_mismatch">
      {{ $t('withdrawalMismatch') }}
    </p>
    <b-button
      type="is-primary is-fullwidth"
      class="mt-5"
      :disabled="!isExpected"
      data-test="withdrawal_confirm_button"
      @click="_sendWithdraw"
    >
      {{ $t('confirm') }}
    </b-button>
  </div>
</template>
<script>
/* eslint-disable no-console */
import { mapState, mapGetters } from 'vuex'
import { fromWei, toBN, toChecksumAddress } from 'web3-utils'

import { parseNote } from '@/utils'

export default {
  props: {
    note: {
      type: String,
      required: true
    },
    recipient: {
      type: String,
      required: true
    },
    withdrawType: {
      type: String,
      required: true
    }
  },
  data() {
    const { args } = this.$store.state.application.notes[this.note]
    const [, nullifierHash, recipient, relayer, fee, refund] = args

    return {
      // What the proof is made for, nobody can change it
      signed: {
        nullifierHash,
        recipient: toChecksumAddress(recipient),
        relayer,
        fee: toBN(fee),
        refund: toBN(refund)
      },
      parsedNote: parseNote(this.note)
    }
  },
  computed: {
    ...mapState('relayer', ['selectedRelayer']),
    ...mapState('fees', ['withdrawalFeeViaRelayer']),
    ...mapState('application', ['ethToReceive']),
    ...mapGetters('metamask', ['networkConfig', 'nativeCurrency']),
    ...mapGetters('metamask', { nativeSymbol: 'currency' }),
    ...mapGetters('token', ['toDecimals', 'fromDecimals', 'getSymbol']),
    decimals() {
      return this.networkConfig.tokens[this.parsedNote.currency].decimals
    },
    received() {
      return toBN(this.fromDecimals(this.parsedNote.amount, this.decimals)).sub(this.signed.fee)
    },
    isExpected() {
      const { nullifierHash, recipient, relayer, fee, refund } = this.signed
      const isRelayer = this.withdrawType === 'relayer'
      const isToken = this.parsedNote.currency !== this.nativeCurrency

      return (
        nullifierHash === this.parsedNote.nullifierHex &&
        recipient.toLowerCase() === this.recipient.toLowerCase() &&
        toBN(relayer).eq(toBN(isRelayer ? this.selectedRelayer.address : 0)) &&
        fee.eq(toBN(isRelayer ? this.withdrawalFeeViaRelayer : 0)) &&
        refund.eq(toBN(isRelayer && isToken ? this.ethToReceive : 0)) &&
        !this.received.isNeg()
      )
    },
    withdrawalMethod() {
      if (this.withdrawType === 'wallet') {
        return 'application/withdraw'
      }

      return 'relayer/relayTornadoWithdraw'
    }
  },
  methods: {
    fromWei,
    async _sendWithdraw() {
      this.$store.dispatch('loading/enable', { message: this.$t('preparingTransactionData') })

      try {
        await this.$store.dispatch(this.withdrawalMethod, {
          note: this.note
        })
        this.$root.$emit('resetWithdraw')
      } catch (e) {
        console.error(e)
        this.$store.dispatch('notice/addNoticeWithInterval', {
          notice: {
            untranslatedTitle: e.message,
            type: 'danger'
          },
          interval: 10000
        })
      } finally {
        this.$store.dispatch('loading/disable')
        this.$parent.close()
      }
    }
  }
}
</script>
