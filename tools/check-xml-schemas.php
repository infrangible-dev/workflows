<?php

declare(strict_types=1);

/**
 * Validates the XML files of a Magento module against the schemas they declare (xsi:noNamespaceSchemaLocation with a
 * URN of Magento, for example urn:magento:module:Magento_Config:etc/system_file.xsd), like Magento does when it reads
 * them: an invalid etc/adminhtml/system.xml stops the console and the configuration in the admin, an invalid layout
 * file the pages. Files without a schema of Magento (phpunit.xml, phpcs.xml) are skipped.
 *
 * Usage:
 *   php check-xml-schemas.php <module directory> <Magento directory>
 *
 * The Magento installation provides the schemas and resolves their URNs (its vendor/autoload.php registers the
 * modules), so the files are checked against the schemas of its version.
 */

if ($argc !== 3) {
    fwrite(STDERR, sprintf("Usage: %s <module directory> <Magento directory>\n", basename($argv[0])));
    exit(1);
}

$moduleDirectory = rtrim($argv[1], '/');
$magentoDirectory = rtrim($argv[2], '/');

if (!is_dir($moduleDirectory)) {
    fwrite(STDERR, sprintf("Module directory not found: %s\n", $moduleDirectory));
    exit(1);
}

if (!is_file($magentoDirectory . '/vendor/autoload.php')) {
    fwrite(STDERR, sprintf("No Magento installation found in: %s\n", $magentoDirectory));
    exit(1);
}

require $magentoDirectory . '/vendor/autoload.php';

// directories that do not belong to the module or are generated
$skippedDirectories = ['.git', '.idea', 'node_modules', 'vendor', 'generated', 'var', 'magento', 'workflows'];

$files = [];
$iterator = new RecursiveIteratorIterator(
    new RecursiveCallbackFilterIterator(
        new RecursiveDirectoryIterator($moduleDirectory, FilesystemIterator::SKIP_DOTS),
        fn(SplFileInfo $file): bool => !$file->isDir() || !in_array($file->getFilename(), $skippedDirectories, true)
    )
);
foreach ($iterator as $file) {
    if ($file->isFile() && strtolower($file->getExtension()) === 'xml') {
        $files[] = $file->getPathname();
    }
}
sort($files);

$checked = 0;
$failed = 0;

foreach ($files as $file) {
    $relativeFile = substr($file, strlen($moduleDirectory) + 1);

    $dom = new DOMDocument();
    libxml_use_internal_errors(true);
    libxml_clear_errors();
    if (!$dom->load($file)) {
        $messages = array_map(fn(LibXMLError $error): string => sprintf(
            'line %d: %s',
            $error->line,
            trim($error->message)
        ), libxml_get_errors());
        printf("%s: not well-formed\n  %s\n", $relativeFile, implode("\n  ", $messages));
        $failed++;
        continue;
    }

    $schema = $dom->documentElement->getAttributeNS(
        'http://www.w3.org/2001/XMLSchema-instance',
        'noNamespaceSchemaLocation'
    );
    if (!str_starts_with($schema, 'urn:magento:')) {
        continue;
    }

    $checked++;

    try {
        $errors = \Magento\Framework\Config\Dom::validateDomDocument($dom, $schema, "line %line%: %message%");
    } catch (\Throwable $exception) {
        printf("%s: schema %s could not be used\n  %s\n", $relativeFile, $schema, trim($exception->getMessage()));
        $failed++;
        continue;
    }

    if ($errors) {
        // Magento appends the lines around the error to each message, the line number is enough
        $messages = array_unique(array_map(
            fn($error): string => trim(preg_replace('/The xml was:.*$/s', '', (string)$error)),
            $errors
        ));
        printf("%s: invalid against %s\n  %s\n", $relativeFile, $schema, implode("\n  ", $messages));
        $failed++;
    }
}

if ($failed > 0) {
    printf("%d of %d XML files with a schema of Magento are invalid\n", $failed, $checked);
    exit(1);
}

printf("%d XML files with a schema of Magento are valid\n", $checked);
