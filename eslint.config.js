import antfu from '@antfu/eslint-config'

export default antfu({
  toml: false,
  markdown: false,
  ignores: [
    'home/**',
    '.agents/**',
    'docs/superpowers/**',
  ],
})
