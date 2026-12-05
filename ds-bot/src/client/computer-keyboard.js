import { createElement as h, Fragment } from 'react'
import { t } from './i18n.js'

const KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space']

export function desktopKeyboard({ key, setKey, text, setText, input, inputReady, button }) {
  return h(Fragment, null,
    h('div', { className: 'bt-computer-row' },
      h('select', { 'aria-label': t('Desktop key'), value: key, onChange: event => setKey(event.target.value) }, KEYS.map(value => h('option', { key: value, value }, value))),
      button('Send key', () => input({ type: 'key', key }), !inputReady)),
    h('form', { className: 'bt-computer-row', onSubmit: event => { event.preventDefault(); input({ type: 'text', text }) } },
      h('input', { value: text, maxLength: 4000, 'aria-label': t('Text to type'), placeholder: t('Text to type'), onChange: event => setText(event.target.value), autoComplete: 'off' }),
      h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: !inputReady || !text }, t('Type text'))))
}
