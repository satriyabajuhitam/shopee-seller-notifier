export interface SharedDomEvent {
  preventDefault(): void;
}

export interface SharedDomElement {
  id: string;
  className: string;
  textContent: string | null;
  hidden: boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: (event: SharedDomEvent) => void): void;
}

export interface SharedInputElement extends SharedDomElement {
  type: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  name: string;
  min: string;
  max: string;
  step: string;
  placeholder: string;
}

export interface SharedButtonElement extends SharedDomElement {
  type: string;
  disabled: boolean;
}

export interface SharedAnchorElement extends SharedDomElement {
  href: string;
  target: string;
  rel: string;
}

export interface SharedFormElement extends SharedDomElement {
  noValidate: boolean;
}

export interface SharedLabelElement extends SharedDomElement {
  htmlFor: string;
}

export interface SharedDomDocument {
  getElementById(elementId: string): SharedDomElement | null;
  createElement(tagName: "input"): SharedInputElement;
  createElement(tagName: "button"): SharedButtonElement;
  createElement(tagName: "a"): SharedAnchorElement;
  createElement(tagName: "form"): SharedFormElement;
  createElement(tagName: "label"): SharedLabelElement;
  createElement(tagName: string): SharedDomElement;
  append(parent: SharedDomElement, ...nodes: Array<SharedDomElement | string>): void;
  replaceChildren(
    parent: SharedDomElement,
    ...nodes: Array<SharedDomElement | string>
  ): void;
}

export function createDefaultDomDocument(nativeDoc: Document): SharedDomDocument {
  const nativeNodes = new WeakMap<SharedDomElement, HTMLElement>();

  function register<T extends HTMLElement>(el: T): T {
    nativeNodes.set(el, el);
    return el;
  }

  function createEl(tagName: "input"): SharedInputElement;
  function createEl(tagName: "button"): SharedButtonElement;
  function createEl(tagName: "a"): SharedAnchorElement;
  function createEl(tagName: "form"): SharedFormElement;
  function createEl(tagName: "label"): SharedLabelElement;
  function createEl(tagName: string): SharedDomElement;
  function createEl(tagName: string): SharedDomElement {
    if (tagName === "input") {
      return register(nativeDoc.createElement("input"));
    }
    if (tagName === "button") {
      return register(nativeDoc.createElement("button"));
    }
    if (tagName === "a") {
      return register(nativeDoc.createElement("a"));
    }
    if (tagName === "form") {
      return register(nativeDoc.createElement("form"));
    }
    if (tagName === "label") {
      return register(nativeDoc.createElement("label"));
    }
    return register(nativeDoc.createElement(tagName));
  }

  function resolveNativeChildren(
    nodes: Array<SharedDomElement | string>,
  ): Array<Node | string> {
    const resolved: Array<Node | string> = [];
    for (const node of nodes) {
      if (typeof node === "string") {
        resolved.push(node);
      } else {
        const nativeChild = nativeNodes.get(node);
        if (nativeChild) {
          resolved.push(nativeChild);
        }
      }
    }
    return resolved;
  }

  return {
    getElementById(elementId: string): SharedDomElement | null {
      const el = nativeDoc.getElementById(elementId);
      return el ? register(el) : null;
    },
    createElement: createEl,
    append(parent: SharedDomElement, ...nodes: Array<SharedDomElement | string>): void {
      const nativeParent = nativeNodes.get(parent);
      if (nativeParent) {
        nativeParent.append(...resolveNativeChildren(nodes));
      }
    },
    replaceChildren(
      parent: SharedDomElement,
      ...nodes: Array<SharedDomElement | string>
    ): void {
      const nativeParent = nativeNodes.get(parent);
      if (nativeParent) {
        nativeParent.replaceChildren(...resolveNativeChildren(nodes));
      }
    },
  };
}
