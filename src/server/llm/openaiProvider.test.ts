import { beforeEach, describe, expect, it, vi } from "vitest";

const generate = vi.fn();
vi.mock("openai", () => ({
  default: class {
    images = { generate };
  },
}));

const { OpenAICompatibleProvider } = await import("./openaiProvider.js");

describe("OpenAICompatibleProvider.generateImage", () => {
  beforeEach(() => {
    generate.mockReset();
    generate.mockResolvedValue({ data: [{ b64_json: "AAAA" }] });
  });

  it("doesn't send response_format to gpt-image models, which reject it", async () => {
    const provider = new OpenAICompatibleProvider("key", "https://example.invalid/v1");

    const images = await provider.generateImage({ model: "gpt-image-1", prompt: "a cat" });

    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).not.toHaveProperty("response_format");
    expect(generate.mock.calls[0][0]).toMatchObject({ model: "gpt-image-1", prompt: "a cat" });
    // gpt-image models always return base64.
    expect(images[0].base64).toBe("AAAA");
  });

  it("asks DALL·E models for base64, since they return a URL by default", async () => {
    const provider = new OpenAICompatibleProvider("key", "https://example.invalid/v1");

    await provider.generateImage({ model: "dall-e-3", prompt: "a cat", size: "1024x1024" });

    expect(generate.mock.calls[0][0]).toMatchObject({
      model: "dall-e-3",
      response_format: "b64_json",
      size: "1024x1024",
    });
  });
});
