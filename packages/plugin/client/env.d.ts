declare module '*.css' {
  const styles: string
  export default styles
}

declare module '@deepseek-ai/dsh-client-ui-primitives' {
  export interface MarkdownLabels {
    code?: {
      copyLabel?: string
      copiedLabel?: string
      toolbarLabels?: {
        codeLabel?: string
        wrapLabel?: string
        unwrapLabel?: string
      }
    }
    footnotes?: string
  }

  export const MarkdownText: (props: { text: string; labels?: MarkdownLabels }) => unknown
}

declare module 'react' {
  export type ReactNode = unknown

  export interface RefObject<T> {
    current: T | null
  }

  export interface SyntheticEvent<T = Element> {
    target: EventTarget & T
    currentTarget: EventTarget & T
    preventDefault(): void
    stopPropagation(): void
  }

  export interface FormEvent<T = Element> extends SyntheticEvent<T> {}
  export interface ChangeEvent<T = Element> extends SyntheticEvent<T> {}
  export interface KeyboardEvent<T = Element> extends SyntheticEvent<T> {
    key: string
    shiftKey: boolean
    nativeEvent?: { isComposing?: boolean }
  }
  export interface ClipboardEvent<T = Element> extends SyntheticEvent<T> {
    clipboardData?: DataTransfer | null
  }

  export function createElement<P extends object>(
    type: ((props: P) => unknown) | (new (props: P) => Component<P, object>),
    props?: P | null,
    ...children: ReactNode[]
  ): ReactNode
  export function createElement(
    type: string | symbol,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactNode

  export const Fragment: unique symbol

  export class Component<P = Record<string, unknown>, S = Record<string, unknown>> {
    props: P
    state: S
    constructor(props: P)
    setState(partial: Partial<S>): void
    render(): ReactNode
  }

  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  export function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T
  export function useRef<T>(initial: T | null): RefObject<T>

  const React: {
    createElement: typeof createElement
    Fragment: typeof Fragment
    Component: typeof Component
    useState: typeof useState
    useEffect: typeof useEffect
    useCallback: typeof useCallback
    useMemo: typeof useMemo
    useRef: typeof useRef
  }
  export default React
}
