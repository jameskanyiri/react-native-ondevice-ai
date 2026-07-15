import type { LLMTool, ToolCall } from "react-native-executorch";

// The Gemma chat template renders tools via `tool.function.{name,description,parameters}`,
// so every tool must be OpenAI-style: wrapped in `{ type: "function", function: {...} }`.
// A flat/misspelled shape corrupts the rendered prompt and the model emits only an end token.
export const TOOL_DEFINATIONS: LLMTool[] = [
    {
        type: "function",
        function: {
            name: "get_weather",
            description: "Get the current weather for a given location.",
            parameters: {
                type: "object",
                properties: {
                    location: {
                        type: "string",
                        description: "The city or location whose weather should be checked",
                    },
                },
                required: ["location"],
            },
        },
    },
]

type WeatherArguments = {
    location?: unknown;
}

async function getWeather(location: string): Promise<string> {
    // Mock result for testing the tool calling flow now

    return JSON.stringify({
        location,
        temperatureCelsius: 24,
        condition: "sunny",
        source: "mock"
    });
}

export async function executeTool(call: ToolCall): Promise<string | null> {
    switch (call.toolName) {
        case "get_weather": {
            const argumentsObject = call.arguments as WeatherArguments;
            const location = argumentsObject.location;

            if (typeof location !== "string" || !location.trim()) {
                return JSON.stringify({
                    error: "A valid location is required"
                });
            }
            return getWeather(location.trim())
        }
        default:
            console.warn(`Unkown tool requested:${call.toolName}`)
            return null;
    }
}