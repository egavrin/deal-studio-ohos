import { highlightVera, SyntaxSpan, syntaxBackground, syntaxBold, syntaxColor } from '../vera/VeraSyntax'

@Component
export struct VeraSourceView {
  @Prop @Watch('refresh') source: string = ''
  @Prop textSize: number = 12
  @Prop wrap: boolean = false
  @Prop selectable: boolean = false
  @Prop dark: boolean = false
  @State spans: SyntaxSpan[] = []

  aboutToAppear(): void {
    this.refresh()
  }

  refresh(): void {
    this.spans = highlightVera(this.source)
  }

  build() {
    Text() {
      ForEach(this.spans, (span: SyntaxSpan) => {
        Span(this.source.substring(span.start, span.end))
          .fontColor(syntaxColor(span.role, this.dark))
          .fontWeight(syntaxBold(span.role) ? FontWeight.Medium : FontWeight.Normal)
      }, (span: SyntaxSpan) => span.start.toString() + ':' + span.end.toString() + ':' + span.role + ':' + this.source.substring(span.start, span.end))
    }
    .fontSize(this.textSize)
    .fontFamily('monospace')
    .fontColor(syntaxColor('plain', this.dark))
    .backgroundColor(syntaxBackground(this.dark))
    .width(this.wrap ? '100%' : undefined)
    .copyOption(this.selectable ? CopyOptions.LocalDevice : CopyOptions.None)
  }
}
