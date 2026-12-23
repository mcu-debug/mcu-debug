// Copyright (c) 2026 MCU-Debug Authors.
// SPDX-License-Identifier: Apache-2.0
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import * as fs from "fs";
import * as winston from "winston";
import JSONC from "jsonc-simple-parser";
import { ConfigurationArguments } from "../adapter/servers/common";
import { expandConfigStrings, McuDebugConfigurationProviderBase } from "../common/config-provider";
import { getHostAdapter } from "../common/host-adapter";
import { CustomTransport } from "../common/logger";
import { minimatch } from "minimatch";

export interface ConfigLoaderArgs {
    json?: string; // JSON file if any
    config: string; // Name of the launch configuration
    configParsed?: any;
    logFile?: string;
    rootFolder?: string;
}

// This file is responsible for loading the debug configuration from a JSON file specified in the CLI arguments,
// processing variable substitutions, and providing the final configuration object to be used for starting the
// debug session.
export class CLIConfigLoader {
    constructor(
        private cliArgs: ConfigLoaderArgs,
        private logger: winston.Logger,
        private forVscode: boolean,
    ) {}

    public async loadConfiguration(args: ConfigLoaderArgs): Promise<ConfigurationArguments | undefined> {
        try {
            let selectedConfig: any = args.configParsed;
            if (!selectedConfig) {
                const jsonContent = fs.readFileSync(args.json!, "utf8");
                const launchConfigs = JSONC.parse(jsonContent);
                let configurations = (launchConfigs as any).configurations;
                if (Array.isArray(configurations) === false) {
                    this.logger.error(`Invalid launch.json format: "configurations" field is missing or not an array in ${args.json}`);
                    return undefined;
                }
                // Select the configurations that are of type "mcu-debug". This allows the launch.json to contain configurations for other debuggers or tools without confusing our CLI.
                configurations = configurations.filter((c: any) => c.type === "mcu-debug");
                if (configurations.length === 0) {
                    this.logger.error(`No configurations of type "mcu-debug" found in ${args.json}`);
                    return undefined;
                }
                selectedConfig = this.selectConfiguration(configurations, args);
                if (!selectedConfig) {
                    this.logger.error(`No configuration selected. Please specify a configuration name or index using the --config argument.`);
                    return undefined;
                }
            }
            const customTransport = CustomTransport.getInstance();
            if (!this.forVscode && selectedConfig.cliOptions?.logFile && customTransport?.usingDefaultLogFile) {
                CustomTransport.getInstance()?.replaceStream(customTransport.usingDefaultLogFile, selectedConfig.cliOptions.logFile);
                try {
                    fs.unlinkSync(customTransport.usingDefaultLogFile!);
                } catch (err) {
                    /* ignore */
                }
                this.cliArgs.logFile = selectedConfig.cliOptions.logFile;
            }

            const configMsg = `Loaded configuration "${selectedConfig.name}"` + (args.json ? ` from ${args.json}` : "") + (this.forVscode ? " for VSCode" : " for CLI");
            this.logger.info(configMsg, { source: "DA" });

            if (selectedConfig.swoConfig?.enabled) {
                this.logger.warn("SWO is not supported in CLI mode. Disabling SWO.");
                delete (selectedConfig as any).swoConfig;
            }
            if (selectedConfig.chainedConfigurations?.enabled) {
                this.logger.warn("Chained configurations are not supported in CLI mode. Ignoring chained configurations.");
                delete (selectedConfig as any).chainedConfigurations;
            }
            if (selectedConfig.graphConfig) {
                this.logger.warn("Graph config is not supported in CLI mode and will be ignored.");
                delete (selectedConfig as any).graphConfig;
            }

            const provider = new CliConfigProvider(this.logger);
            const folder = selectedConfig.cwd || process.cwd();
            try {
                // We first resolve the configuration unprocessed. We may get new/modified variables.
                // We are following what VSCode does and it orders the resolution as following:
                // 1. Resolve the configuration unprocessed.
                // 2. Perform variable substitution on the resolved configuration.
                // 3. Resolve the configuration with substituted variables - will do another round of variable substitution.
                let resolvedConfig = await provider.resolveDebugConfiguration(folder, selectedConfig);
                if (resolvedConfig) {
                    resolvedConfig = this.processVarSubstitutions(args, resolvedConfig); // May exit app, if there is a crash
                }
                if (resolvedConfig) {
                    resolvedConfig = await provider.resolveDebugConfigurationWithSubstitutedVariables(folder, resolvedConfig);
                }
                if (!resolvedConfig) {
                    this.logger.error("Failed to resolve debug configuration.");
                    return undefined;
                }
                this.warnUnsubstitutedVariables(resolvedConfig);
                return resolvedConfig as ConfigurationArguments;
            } catch (error) {
                this.logger.error("Error in resolving debug configuration: " + (error instanceof Error ? error.message : String(error)));
                return undefined;
            }
        } catch (error) {
            this.logger.error("Failed to load configuration from launch.json: " + (error instanceof Error ? error.message : String(error)));
            return undefined;
        }
    }

    private printConfigs(configurations: any[], args: ConfigLoaderArgs): void {
        configurations = configurations.filter((c: any) => c.type === "mcu-debug");
        if (configurations.length === 0) {
            this.logger.info(`No configurations of type "mcu-debug" found in ${args.json}`);
            return;
        }
        this.logger.info(`Available 'mcu-debug' configurations in ${args.json}:`);
        configurations.forEach((config: any, index: number) => {
            this.logger.info(`  [${index}] ${config.name}`);
        });
    }

    private selectConfiguration(configurations: any[], args: ConfigLoaderArgs): any | undefined {
        // Look for a configuration with a name that exactly matches the provided config argument. Case-sensitive match first since that's more intuitive and most users will expect it to be case-sensitive. If that fails, we'll try a case-insensitive match before giving up.
        let selectedConfig = configurations.find((c: any) => c.name === args.config);
        if (selectedConfig) {
            this.logger.info(`Selected configuration with name "${args.config}" from ${args.json}`);
            return selectedConfig;
        }
        // Look for a configuration with a name that exactly matches the provided config argument. case-insensitive this time since some users might not realize the name matching is case-sensitive.
        selectedConfig = configurations.find((c: any) => c.name.toLowerCase() === args.config.toLowerCase());
        if (selectedConfig) {
            this.logger.info(`Selected configuration with name "${args.config}" from ${args.json}`);
            return selectedConfig;
        }

        const isNumber = /\d+/.test(args.config) && !isNaN(Number(args.config));
        if (isNumber) {
            const index = Number(args.config);
            if (index >= 0 && index < configurations.length) {
                selectedConfig = configurations[index];
                this.logger.info(`Selected configuration at index ${index}:${selectedConfig.name} from ${args.json}`);
                return selectedConfig;
            }
        }
        // See if we can do a glob match, but it has to match exactly one configuration to avoid ambiguity.
        const options = { nocase: true, nonegate: true, nocomment: true };
        const cName = "**" + args.config.replace(/^\**/, "").replace(/\**$/, "") + "**";
        const globMatches = configurations.filter((c: any) => minimatch(c.name, cName, options));
        if (globMatches.length === 1) {
            selectedConfig = globMatches[0];
            this.logger.info(`Selected configuration with name "${selectedConfig.name}" from ${args.json} using glob pattern "${args.config}"`);
            return selectedConfig;
        } else if (globMatches.length > 1) {
            this.logger.error(`Multiple configurations match the glob pattern "${args.config}" in ${args.json}. Please specify a more specific name or index.`);
            this.printConfigs(configurations, args);
            process.exit(1);
        } else {
            this.logger.error(`Configuration with name "${args.config}" not found in ${args.json}`);
        }

        // Lets prompt to get configuration. First llist all available configurations in the log so the user knows
        // what they are. We could also consider implementing an interactive prompt to select the configuration, but
        // for now we'll just log the available configurations and ask the user to specify one using the --config argument.
        this.printConfigs(configurations, args);

        // If stdin is a TTY or TUI, maybe we should promppt the user to select a configuration instead of just giving up?
        // For now, we'll just give up since implementing a prompt is a bit more work and we want to get this out. We can
        // always add a prompt later if users want it. We also don't know if we are in a TUI
        this.logger.info(`Please specify a configuration name or index using the --config argument.`);
        return undefined;
    }

    private processVarSubstitutions(args: ConfigLoaderArgs, config: any): any {
        try {
            const rootFolder = args.rootFolder || process.cwd();
            config = expandConfigStrings(rootFolder, config);
            return config;
        } catch (error) {
            this.logger.error("Failed to process variable substitutions in launch.json: " + (error instanceof Error ? error.message : String(error)));
            process.exit(1);
        }
    }

    private warnUnsubstitutedVariables(config: any): void {
        const substitutedContent = JSON.stringify(config);
        const varRegex = /\$\{[^\}]+\}/g;
        const unsubstitutedVars = substitutedContent.match(varRegex);
        if (unsubstitutedVars) {
            const uniqueVars = Array.from(new Set(unsubstitutedVars));
            this.logger.warn(`The following variables in configuration '${config.name}' were not substituted: ${uniqueVars.join(", ")}`);
        }
    }
}

export class CliConfigProvider extends McuDebugConfigurationProviderBase {
    constructor(private logger: winston.Logger) {
        super(true);
    }

    override provideDebugConfigurations(): { [key: string]: any }[] {
        this.logger.warn("provideDebugConfigurations is not supported in CLI mode. Returning empty array.");
        return [];
    }

    override async resolveDebugConfiguration(folder: string, _config: any): Promise<any> {
        let config = _config as ConfigurationArguments;
        try {
            // This is done before any variable substitutions occur
            config = (await super.resolveDebugConfiguration(folder, config)) as ConfigurationArguments;
        } catch (error) {
            this.logger.error("Error in resolveDebugConfiguration: " + (error instanceof Error ? error.message : String(error)));
            return undefined;
        }
        return config;
    }

    override async resolveDebugConfigurationWithSubstitutedVariables(folder: string, _config: any): Promise<any> {
        let config = _config as ConfigurationArguments;

        try {
            config = (await super.resolveDebugConfigurationWithSubstitutedVariables(folder, config)) as ConfigurationArguments;
        } catch (error) {
            this.logger.error("Error in resolveDebugConfigurationWithSubstitutedVariables: " + (error instanceof Error ? error.message : String(error)));
            return undefined;
        }
        if (!config) {
            this.logger.error("resolveDebugConfiguration returned undefined.");
            return undefined;
        }
        return config;
    }
}
