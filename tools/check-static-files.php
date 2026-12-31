<?php

declare(strict_types=1);

/**
 * Checks that the static files a Magento module refers to exist in the Magento version:
 * - CSS and JavaScript files in the layout files (<css>, <link> and <script> with src)
 * - the RequireJS dependencies of the JavaScript files of the module
 * - the RequireJS dependencies of the JavaScript files of Magento that the layout files load: Magento_Theme::js/
 *   bootstrap.js still requires jquery/fileUploader/jquery.fileupload-ui, which Magento removed in 2.4.7
 *
 * A missing file is more than a failed request: in the developer mode, Magento answers it with a new session cookie.
 * On a page of the admin, this logs the user out, so the next request of the page and the next click end on the login
 * page.
 *
 * Usage:
 *   php check-static-files.php <module directory> <Magento directory>
 *
 * Files are searched in the modules of Magento, in the library (lib/web) and in the themes. Dependencies that a
 * requirejs-config.js maps are not checked.
 */

use Magento\Framework\Component\ComponentRegistrar;

if ($argc !== 3) {
    fwrite(STDERR, sprintf("Usage: %s <module directory> <Magento directory>\n", basename($argv[0])));
    exit(1);
}

$moduleDirectory = rtrim($argv[1], '/');
$magentoDirectory = rtrim($argv[2], '/');

if (!is_file($moduleDirectory . '/src/etc/module.xml')) {
    printf("No Magento module in %s, nothing to check\n", $moduleDirectory);
    exit(0);
}

if (!is_file($magentoDirectory . '/vendor/autoload.php')) {
    fwrite(STDERR, sprintf("No Magento installation found in: %s\n", $magentoDirectory));
    exit(1);
}

require $magentoDirectory . '/vendor/autoload.php';

$registrar = new ComponentRegistrar();

$modules = $registrar->getPaths(ComponentRegistrar::MODULE);
$modules[(string)simplexml_load_file($moduleDirectory . '/src/etc/module.xml')->module['name']] =
    $moduleDirectory . '/src';

$themes = $registrar->getPaths(ComponentRegistrar::THEME);

$libraries = array_filter(
    [$magentoDirectory . '/lib/web', $magentoDirectory . '/vendor/magento/magento2-base/lib/web'],
    is_dir(...)
);

if ($libraries === []) {
    fwrite(STDERR, sprintf("No JavaScript library (lib/web) found in: %s\n", $magentoDirectory));
    exit(1);
}

/**
 * Returns the files below the directory with one of the extensions.
 */
$findFiles = function (string $directory, string $extension): array {
    if (!is_dir($directory)) {
        return [];
    }
    $files = [];
    $iterator = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($directory, FilesystemIterator::SKIP_DOTS)
    );
    foreach ($iterator as $file) {
        if ($file->isFile() && strtolower($file->getExtension()) === $extension) {
            $files[] = $file->getPathname();
        }
    }
    sort($files);

    return $files;
};

/**
 * Returns the path of the static file in the area, null if it does not exist. CSS files can be compiled from LESS.
 */
$findStaticFile = function (?string $module, string $path, string $area) use ($modules, $themes, $libraries): ?string {
    $directories = [];
    if ($module === null) {
        $directories = $libraries;
        foreach ($themes as $theme) {
            $directories[] = $theme . '/web';
        }
    } else {
        foreach (array_unique([$area, 'base']) as $viewArea) {
            $directories[] = ($modules[$module] ?? '') . '/view/' . $viewArea . '/web';
        }
        foreach ($themes as $theme) {
            $directories[] = $theme . '/' . $module . '/web';
        }
    }
    foreach ($directories as $directory) {
        foreach ([$path, preg_replace('/\.css$/', '.less', $path), preg_replace('/\.min(\.\w+)$/', '$1', $path)] as $name) {
            if (is_file($directory . '/' . $name)) {
                return $directory . '/' . $name;
            }
        }
    }

    return null;
};

// names that a requirejs-config.js maps to other files, for example 'jquery/ui' or 'priceBox'
$mappedNames = [];
foreach ([...array_values($modules), ...array_values($themes)] as $directory) {
    $configurations = [
        $directory . '/requirejs-config.js',
        ...(glob($directory . '/view/*/requirejs-config.js') ?: []),
        ...(glob($directory . '/*/requirejs-config.js') ?: [])
    ];
    foreach (array_filter($configurations, is_file(...)) as $configuration) {
        preg_match_all('/[\'"]?([\w.\/-]+)[\'"]?\s*:/', (string)file_get_contents($configuration), $matches);
        $mappedNames += array_fill_keys($matches[1], true);
    }
}

/**
 * Returns the dependencies of the JavaScript file that do not exist.
 */
$findMissingDependencies = function (string $file, string $area) use ($findStaticFile, $mappedNames, $modules): array {
    $script = preg_replace(['~/\*.*?\*/~s', '~^\s*//.*$~m'], '', (string)file_get_contents($file));
    preg_match_all('/\b(?:define|require)\s*\(\s*(?:[\'"][^\'"]+[\'"]\s*,\s*)?\[([^\]]*)\]/', $script, $lists);

    $missing = [];
    foreach ($lists[1] as $list) {
        preg_match_all('/[\'"]([^\'"]+)[\'"]/', $list, $names);
        foreach ($names[1] as $name) {
            $isText = str_starts_with($name, 'text!');
            $path = $isText ? substr($name, 5) : $name;
            // plugins, addresses, relative names and short names such as 'jquery' or 'ko'
            if (!preg_match('~^[\w-]+(/[\w.-]+)+$~', $path)) {
                continue;
            }
            // a mapped directory counts for the files in it, a short name such as 'jquery' only for itself
            $prefix = $path;
            while (str_contains($prefix, '/') && !isset($mappedNames[$prefix])) {
                $prefix = dirname($prefix);
            }
            if (str_contains($prefix, '/')) {
                continue;
            }
            [$first, $rest] = explode('/', $path, 2);
            $module = preg_match('/^[A-Z]\w*_[A-Z]\w*$/', $first) ? $first : null;
            if ($module !== null && !isset($modules[$module])) {
                // a module that is not installed, composer-require-checker reports missing requirements
                continue;
            }
            $extension = $isText ? '' : '.js';
            if ($findStaticFile($module, ($module === null ? $path : $rest) . $extension, $area) === null) {
                $missing[] = $name;
            }
        }
    }

    return array_unique($missing);
};

$failed = 0;
$checked = 0;

foreach (['adminhtml', 'frontend', 'base'] as $area) {
    $viewDirectory = $moduleDirectory . '/src/view/' . $area;

    foreach ([...$findFiles($viewDirectory . '/layout', 'xml'), ...$findFiles($viewDirectory . '/page_layout', 'xml')] as $file) {
        $relativeFile = substr($file, strlen($moduleDirectory) + 1);
        $document = new DOMDocument();
        if (!@$document->load($file)) {
            // reported by check-xml-schemas.php
            continue;
        }
        foreach ((new DOMXPath($document))->query('/page/head/*[@src]') as $node) {
            $source = $node->getAttribute('src');
            if ($node->getAttribute('src_type') === 'url' || preg_match('~^(https?:)?//~', $source)) {
                continue;
            }
            $checked++;
            $parts = explode('::', $source, 2);
            $module = isset($parts[1]) ? $parts[0] : null;
            $staticFile = $findStaticFile($module, $parts[1] ?? $parts[0], $area);
            if ($staticFile === null) {
                printf("%s:%d: %s does not exist\n", $relativeFile, $node->getLineNo(), $source);
                $failed++;
                continue;
            }
            if (!str_ends_with($staticFile, '.js') || str_starts_with($staticFile, $moduleDirectory . '/')) {
                continue;
            }
            foreach ($findMissingDependencies($staticFile, $area) as $name) {
                printf(
                    "%s:%d: %s requires %s, which does not exist\n",
                    $relativeFile,
                    $node->getLineNo(),
                    $source,
                    $name
                );
                $failed++;
            }
        }
    }

    foreach ($findFiles($viewDirectory . '/web', 'js') as $file) {
        $checked++;
        foreach ($findMissingDependencies($file, $area) as $name) {
            printf("%s: requires %s, which does not exist\n", substr($file, strlen($moduleDirectory) + 1), $name);
            $failed++;
        }
    }
}

if ($failed > 0) {
    printf("%d references to static files that do not exist\n", $failed);
    exit(1);
}

printf("The static files that %d layout entries and JavaScript files use exist\n", $checked);
