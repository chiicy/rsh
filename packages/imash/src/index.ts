export interface ImaShOptions {
  endpoint?: string;
}

export interface ImaShClient {
  kind: "imash";
  endpoint?: string;
  connected: false;
}

export function createImaSh(options: ImaShOptions = {}): ImaShClient {
  return {
    kind: "imash",
    endpoint: options.endpoint,
    connected: false,
  };
}
