/**
 * ESLint rules for findings of the JavaScript inspections of PhpStorm that the rules of the Magento coding standard do
 * not cover, loaded by tools/check-eslint.sh. PhpStorm resolves names and functions with the JavaScript of the whole
 * project; these rules use the JavaScript of Magento (settings.infrangible.magentoRoot) and of the module instead:
 *
 * - known-window-properties: a property of window must be a global of the browser or of JavaScript, or be declared in
 *   the JavaScript of Magento or of the module (window.name = ..., or var, let, const or function at the start of a
 *   line); PhpStorm reports others as "Unresolved variable". Values that Magento writes into the page (for example
 *   window.checkoutConfig in a template) come from the models of Magento instead, like Magento_Checkout/js/model/quote.
 *
 * - magento-function-calls: calls of functions of Magento modules and libraries that a module loads with define() or
 *   require(), for example priceUtils.formatPrice(...) with 'Magento_Catalog/js/price-utils': the function must not be
 *   deprecated (@deprecated, PhpStorm: "Deprecated symbol used") and the number of arguments must match its @param tags,
 *   where optional parameters are written as [name] or {Type=} (PhpStorm: "Invalid number of arguments, expected 3").
 *
 * A finding that cannot be avoided is suppressed with a reason:
 *
 *   // eslint-disable-next-line infrangible/known-window-properties -- the template of the module writes it
 */

import fs from 'node:fs';
import path from 'node:path';
import * as espree from 'espree';
import globals from 'globals';

const declarationsByRoot = new Map();
const signaturesByFile = new Map();

/**
 * Returns the JavaScript files below the directory, without minified files.
 *
 * @param {String} directory
 * @param {String[]} files
 * @return {String[]}
 */
function findScripts(directory, files = []) {
    let entries = [];

    try {
        entries = fs.readdirSync(directory, {withFileTypes: true});
    } catch {
        return files;
    }

    for (const entry of entries) {
        const entryPath = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            if (entry.name !== 'node_modules') {
                findScripts(entryPath, files);
            }
        } else if (entry.name.endsWith('.js') && !entry.name.endsWith('.min.js')) {
            files.push(entryPath);
        }
    }

    return files;
}

/**
 * Returns the directories with the JavaScript of Magento: the library and the view directories of the modules.
 *
 * @param {String} magentoRoot
 * @return {String[]}
 */
function magentoScriptDirectories(magentoRoot) {
    const directories = [path.join(magentoRoot, 'lib/web')];

    for (const parent of [path.join(magentoRoot, 'vendor/magento'), path.join(magentoRoot, 'app/code/Magento')]) {
        let entries = [];

        try {
            entries = fs.readdirSync(parent);
        } catch {
            continue;
        }

        for (const entry of entries) {
            directories.push(path.join(parent, entry, 'view'));
        }
    }

    return directories;
}

/**
 * Returns the names that the JavaScript of Magento and of the module declares as globals.
 *
 * @param {String} magentoRoot
 * @param {String} moduleRoot
 * @return {Set<String>}
 */
function declaredGlobals(magentoRoot, moduleRoot) {
    const key = magentoRoot + '\n' + moduleRoot;

    if (!declarationsByRoot.has(key)) {
        const names = new Set(),
            directories = magentoScriptDirectories(magentoRoot).concat([moduleRoot]),
            patterns = [/\bwindow\.([A-Za-z_$][\w$]*)\s*=(?!=)/g, /^(?:var|let|const|function)\s+([A-Za-z_$][\w$]*)/gm];

        for (const directory of directories) {
            for (const file of findScripts(directory)) {
                const code = fs.readFileSync(file, 'utf8');

                for (const pattern of patterns) {
                    for (const match of code.matchAll(pattern)) {
                        names.add(match[1]);
                    }
                }
            }
        }

        declarationsByRoot.set(key, names);
    }

    return declarationsByRoot.get(key);
}

/**
 * Returns the file of a dependency of define() or require() in Magento, null if it is not part of Magento.
 *
 * @param {String} magentoRoot
 * @param {String} dependency for example Magento_Catalog/js/price-utils or mage/translate
 * @return {String|null}
 */
function dependencyFile(magentoRoot, dependency) {
    const match = /^Magento_([A-Za-z]+)\/(.+)$/.exec(dependency),
        candidates = [];

    if (match) {
        const moduleDirectory = 'module-' + match[1].replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

        for (const area of ['base', 'frontend', 'adminhtml']) {
            candidates.push(path.join(magentoRoot, 'vendor/magento', moduleDirectory, 'view', area, 'web',
                match[2] + '.js'));
            candidates.push(path.join(magentoRoot, 'app/code/Magento', match[1], 'view', area, 'web', match[2] + '.js'));
        }
    } else if (/^[a-z][\w-]*\/[\w/.-]+$/.test(dependency)) {
        candidates.push(path.join(magentoRoot, 'lib/web', dependency + '.js'));
    }

    return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

/**
 * Returns the @param tags and the @deprecated tag of a JSDoc comment.
 *
 * @param {String} comment the text of the comment
 * @return {{params: Array<{name: String, optional: Boolean}>, deprecated: String|null}}
 */
function parseDocBlock(comment) {
    const params = [];
    let deprecated = null;

    for (const match of comment.matchAll(/@param\s+(?:\{([^}]*)\}\s*)?(\[)?([A-Za-z_$][\w$.]*)/g)) {
        // properties of a parameter (options.name) are no parameters of their own
        if (!match[3].includes('.')) {
            params.push({name: match[3], optional: Boolean(match[2]) || /=\s*$/.test(match[1] || '')});
        }
    }

    const deprecatedMatch = /@deprecated\b([^\n]*)/.exec(comment);

    if (deprecatedMatch) {
        deprecated = deprecatedMatch[1].replace(/\*\/\s*$/, '').trim();
    }

    return {params, deprecated};
}

/**
 * Returns whether the function uses the arguments object, so that it takes more arguments than its parameters.
 *
 * @param {Object} functionNode
 * @return {Boolean}
 */
function usesArguments(functionNode) {
    let found = false;

    /**
     * Walks the nodes below the function, without nested functions other than arrow functions.
     *
     * @param {Object} node
     */
    function walk(node) {
        if (found || !node || typeof node.type !== 'string') {
            return;
        }

        if (node.type === 'Identifier' && node.name === 'arguments') {
            found = true;

            return;
        }

        for (const key of Object.keys(node)) {
            if (key === 'parent') {
                continue;
            }

            const value = node[key];

            if (Array.isArray(value)) {
                value.forEach(child => {
                    if (child && typeof child.type === 'string' && !/^Function/.test(child.type)) {
                        walk(child);
                    }
                });
            } else if (value && typeof value.type === 'string' && !/^Function/.test(value.type)) {
                walk(value);
            }
        }
    }

    walk(functionNode.body);

    return found;
}

/**
 * Returns the signatures of the functions of a file of Magento by name, null for a name with different signatures.
 *
 * @param {String} file
 * @return {Map<String, Object|null>}
 */
function signatures(file) {
    if (signaturesByFile.has(file)) {
        return signaturesByFile.get(file);
    }

    const result = new Map(),
        aliases = [];
    let ast = null;

    try {
        ast = espree.parse(fs.readFileSync(file, 'utf8'), {
            ecmaVersion: 'latest',
            sourceType: 'script',
            comment: true,
            range: true
        });
    } catch {
        signaturesByFile.set(file, result);

        return result;
    }

    const comments = ast.comments.filter(comment => comment.type === 'Block' && comment.value.startsWith('*'));

    /**
     * Returns the JSDoc comment that ends directly before the position, only separated by white space.
     *
     * @param {Number} start
     * @param {String} code
     * @return {Object|null}
     */
    function docBlockBefore(start, code) {
        for (let index = comments.length - 1; index >= 0; index--) {
            const comment = comments[index];

            if (comment.range[1] <= start) {
                return /^\s*$/.test(code.slice(comment.range[1], start)) ? comment : null;
            }
        }

        return null;
    }

    const code = fs.readFileSync(file, 'utf8');

    /**
     * Adds the signature of a function, or marks the name as ambiguous if it has another one already.
     *
     * @param {String} name
     * @param {Object} functionNode
     * @param {Number} start the start of the statement or property in front of which the comment is
     */
    function add(name, functionNode, start) {
        const comment = docBlockBefore(start, code),
            doc = comment ? parseDocBlock(comment.value) : null;

        if (!doc) {
            return;
        }

        const hasRest = functionNode.params.some(param => param.type === 'RestElement'),
            params = doc.params.length > 0 || functionNode.params.length === 0 ? doc.params :
                functionNode.params.map(() => ({optional: true})),
            signature = {
                deprecated: doc.deprecated,
                required: params.reduce((count, param, index) => param.optional ? count : index + 1, 0),
                maximum: hasRest || usesArguments(functionNode) ? Infinity : Math.max(params.length,
                    functionNode.params.length)
            };

        if (!result.has(name)) {
            result.set(name, signature);
        } else if (JSON.stringify(result.get(name)) !== JSON.stringify(signature)) {
            result.set(name, null);
        }
    }

    /**
     * Collects the functions below the node.
     *
     * @param {Object} node
     * @param {Object|null} statement the statement or property that contains the node
     */
    function collect(node, statement) {
        if (!node || typeof node.type !== 'string') {
            return;
        }

        const isFunction = value => value && /^(FunctionExpression|ArrowFunctionExpression)$/.test(value.type);

        if (node.type === 'FunctionDeclaration' && node.id) {
            add(node.id.name, node, node.range[0]);
        } else if (node.type === 'Property' && !node.computed && isFunction(node.value)) {
            add(node.key.name || node.key.value, node.value, node.range[0]);
        } else if (node.type === 'Property' && !node.computed && node.value.type === 'Identifier') {
            aliases.push([node.key.name || node.key.value, node.value.name]);
        } else if (node.type === 'MethodDefinition' && !node.computed) {
            add(node.key.name, node.value, node.range[0]);
        } else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && isFunction(node.init)) {
            add(node.id.name, node.init, statement ? statement.range[0] : node.range[0]);
        } else if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' &&
            !node.left.computed && isFunction(node.right)) {
            add(node.left.property.name, node.right, statement ? statement.range[0] : node.range[0]);
        }

        const nextStatement = /Statement$|Declaration$/.test(node.type) ? node : statement;

        for (const key of Object.keys(node)) {
            const value = node[key];

            if (Array.isArray(value)) {
                value.forEach(child => collect(child, nextStatement));
            } else if (value && typeof value.type === 'string') {
                collect(value, nextStatement);
            }
        }
    }

    collect(ast, null);

    // exported under another name: return {formatPrice: formatPrice}
    for (const [name, target] of aliases) {
        if (name !== target && result.has(target)) {
            if (!result.has(name)) {
                result.set(name, result.get(target));
            } else if (JSON.stringify(result.get(name)) !== JSON.stringify(result.get(target))) {
                result.set(name, null);
            }
        }
    }

    signaturesByFile.set(file, result);

    return result;
}

/**
 * Returns the settings of the rules.
 *
 * @param {Object} context
 * @return {{magentoRoot: String, moduleRoot: String}}
 */
function settings(context) {
    const values = (context.settings || {}).infrangible || {};

    return {
        magentoRoot: values.magentoRoot || '',
        moduleRoot: values.moduleRoot || context.cwd || process.cwd()
    };
}

const browserGlobals = new Set(Object.keys(Object.assign({}, globals.builtin, globals.browser, globals.jquery,
    globals.amd)));

export default {
    meta: {name: 'infrangible'},
    rules: {
        'known-window-properties': {
            meta: {
                type: 'problem',
                docs: {description: 'Properties of window that are declared in JavaScript (PhpStorm: Unresolved variable)'},
                schema: []
            },
            create(context) {
                const {magentoRoot, moduleRoot} = settings(context);

                return {
                    MemberExpression(node) {
                        if (node.computed || node.object.type !== 'Identifier' || node.object.name !== 'window' ||
                            node.property.type !== 'Identifier') {
                            return;
                        }

                        const name = node.property.name;

                        // the declaration itself
                        if (node.parent.type === 'AssignmentExpression' && node.parent.left === node) {
                            return;
                        }

                        if (browserGlobals.has(name) || (magentoRoot && declaredGlobals(magentoRoot, moduleRoot).has(name))) {
                            return;
                        }

                        context.report({
                            node: node.property,
                            message: 'window.' + name + ' is declared in no JavaScript of Magento or the module ' +
                                '(PhpStorm: Unresolved variable); use the model of Magento that provides the value, ' +
                                'for example Magento_Checkout/js/model/quote for window.checkoutConfig'
                        });
                    }
                };
            }
        },
        'magento-function-calls': {
            meta: {
                type: 'problem',
                docs: {description: 'Calls of functions of Magento: not deprecated, matching number of arguments'},
                schema: []
            },
            create(context) {
                const {magentoRoot} = settings(context),
                    dependenciesByParam = new Map();

                if (!magentoRoot) {
                    return {};
                }

                return {
                    CallExpression(node) {
                        const callee = node.callee;

                        // define([...], function (...) {}) and require([...], function (...) {})
                        if (callee.type === 'Identifier' && /^(define|require|requirejs)$/.test(callee.name)) {
                            const list = node.arguments.find(argument => argument.type === 'ArrayExpression'),
                                factory = node.arguments.find(argument => /Function/.test(argument.type));

                            if (list && factory) {
                                factory.params.forEach((param, index) => {
                                    const element = list.elements[index];

                                    if (param.type === 'Identifier' && element && element.type === 'Literal' &&
                                        typeof element.value === 'string') {
                                        dependenciesByParam.set(param.name, element.value);
                                    }
                                });
                            }

                            return;
                        }

                        if (callee.type !== 'MemberExpression' || callee.computed ||
                            callee.object.type !== 'Identifier' || !dependenciesByParam.has(callee.object.name)) {
                            return;
                        }

                        const dependency = dependenciesByParam.get(callee.object.name),
                            file = dependencyFile(magentoRoot, dependency),
                            signature = file ? signatures(file).get(callee.property.name) : null,
                            name = callee.object.name + '.' + callee.property.name;

                        if (!signature) {
                            return;
                        }

                        if (signature.deprecated !== null) {
                            context.report({
                                node: callee.property,
                                message: name + ' is deprecated in ' + dependency +
                                    (signature.deprecated ? ': ' + signature.deprecated : '') +
                                    ' (PhpStorm: Deprecated symbol used)'
                            });
                        }

                        if (node.arguments.some(argument => argument.type === 'SpreadElement')) {
                            return;
                        }

                        const count = node.arguments.length;

                        if (count < signature.required || count > signature.maximum) {
                            const expected = signature.required === signature.maximum ? String(signature.required) :
                                signature.maximum === Infinity ? 'at least ' + signature.required :
                                    signature.required + ' to ' + signature.maximum;

                            context.report({
                                node: callee.property,
                                message: name + ' of ' + dependency + ' expects ' + expected + ' arguments, not ' +
                                    count + ' (PhpStorm: Invalid number of arguments); only parameters written as [name] or ' +
                                    '{Type=} in its @param tags are optional'
                            });
                        }
                    }
                };
            }
        }
    }
};
