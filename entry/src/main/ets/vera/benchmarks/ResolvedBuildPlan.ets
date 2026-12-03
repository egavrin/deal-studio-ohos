import { Composition, Sketch, screenPlan, partsContract, customInputs, ComposeResult, parseSketch } from '../VeraCompose'
import { PlanSlot } from '../ScreenPlan'
import { AgentHost } from '../agent/AgentHost'
import { AgentRequest, PreparedAgent, AgentResult } from '../agent/VeraAgent'
import { PreparedScreen, RouteRequest } from '../agent/VeraBuildRoute'
import { prepareHole } from '../agent/AgentHole'
import { BlockFill } from '../SectionFill'
import { SurfaceBrief } from '../agent/AgentSurface'

/** Historical captures retained the parsed selector decisions, not all original response bodies.
 * This is their semantic equivalent at the boundary: no source, bytecode, guides, fragment specs or code request. */
export class ResolvedBuildPlan {
  plannerResponse: string = ''
  composition: Composition = new Composition(new Sketch())
  brief: SurfaceBrief | null = null
  sceneAllowed: boolean = true
  scene: string = ''
  widget: boolean = false
  values: Map<string, string>[] = []
  baseValues: Map<string, string>[] = []
  holeBodies: Map<string, string> = new Map<string, string>()
  slotDecisions: PlanSlot[] = []
  looked: Map<string, string> = new Map<string, string>()
  cannot: Map<string, string> = new Map<string, string>()
}

/** Use the same composition/assembly helpers and resume seam as the real workflow. */
export async function restoreResolvedBuild(prompt: string, frozen: ResolvedBuildPlan, host: AgentHost): Promise<PreparedScreen> {
  let state = new PreparedScreen()
  state.request = new RouteRequest()
  let request = new AgentRequest()
  request.prompt = prompt
  request.widget = frozen.widget
  request.scene = frozen.scene
  request.sceneAllowed = frozen.sceneAllowed
  state.request.agent = request
  state.brief = frozen.brief
  state.language = host.language
  state.surfaceGuide = host.surfaceGuide
  state.worldGuide = host.worldGuide
  state.looked = frozen.looked
  state.cannot = frozen.cannot
  host.looked = frozen.looked
  host.cannot = frozen.cannot
  let agent = new PreparedAgent()
  agent.request = request
  agent.values = frozen.values
  let result = new AgentResult()
  let composed = new ComposeResult()
  composed.sketch = frozen.plannerResponse
  composed.parsed = parseSketch(frozen.plannerResponse)
  composed.composition = frozen.composition
  composed.answers = frozen.composition.answers
  composed.dropped = frozen.composition.dropped
  composed.unboundNeeds = frozen.composition.unboundNeeds
  result.composed = composed
  let plan = screenPlan(frozen.composition, frozen.values)
  if (frozen.slotDecisions.length > 0) {
    for (let decision of frozen.slotDecisions) {
      let at = plan.slots.findIndex((slot: PlanSlot): boolean => slot.id === decision.id)
      if (at < 0) { plan.slots.push(decision) } else { plan.slots[at] = decision }
    }
  }
  result.screen = plan
  if (frozen.composition.blocks.length > 0) {
    let fill = new BlockFill()
    fill.values = frozen.values
    fill.baseValues = frozen.baseValues
    fill.holeBodies = frozen.holeBodies
    result.blockFill = fill
    result.blocks = frozen.composition.blocks
  }
  agent.result = result
  agent.phase = 'settle'
  if (plan.toWrite().length > 0) {
    agent.hole = await prepareHole(plan, prompt, customInputs(frozen.composition), host, [], partsContract(frozen.composition))
    agent.phase = 'hole'
  }
  state.agent = agent
  return state
}
