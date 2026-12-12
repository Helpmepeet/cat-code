import type { Command } from '../../commands.js'

const goal = {
  type: 'local-jsx',
  name: 'goal',
  description: 'Set, view, or resume a saved chat goal',
  argumentHint:
    '[pause|resume|clear|replace <objective>|replace --budget N <objective>|--budget N <objective>|<objective>]',
  immediate: true,
  load: () => import('./goal.js'),
} satisfies Command

export default goal
