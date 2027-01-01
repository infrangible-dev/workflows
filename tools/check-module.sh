#!/usr/bin/env bash
# Runs the checks of .github/workflows/magento-module.yml for one or more modules in an installed shop, to be used
# before a push: a finding then fails here and not in GitHub Actions. The workflow still is the decisive check, because it
# runs with all supported Magento versions.
#
# The checks run at the same time, each with its output only if it fails. Checks whose tool is missing are listed as
# "not run". Install them in the container of the shop with Cosyses: cosyses Node.js 22.22, CSpell, PHPCPD, Rector,
# ComposerRequireChecker and PHPStanDeprecationRules. DEPRECATIONS_DIR is the directory with PHPStan 2 and its
# deprecation rules (default: the one of Cosyses).
#
# The phpstan.neon of the modules includes the rules of infrangible/phpstan-magento from ../magento, so the directory
# "magento" next to the modules has to be the shop or a link to it, like in the workflow.
#
# PHPUnit and PHPStan load the classes of the module that is installed in the shop. A module whose installed copy differs
# from the checked directory fails, because the checks would report the state of the old files.
#
# Usage: tools/check-module.sh <Magento root> <module directory> [<module directory> ...]
# Exit code: 0 if no check failed, 1 otherwise

set -u

magentoRoot="$(cd "${1:?Usage: $0 <Magento root> <module directory> [<module directory> ...]}" && pwd)"
shift
if [[ "$#" -eq 0 ]]; then
  >&2 echo "Usage: $0 <Magento root> <module directory> [<module directory> ...]"
  exit 1
fi

tools="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
missing=()
deprecationsDir="${DEPRECATIONS_DIR:-/usr/local/lib/composer-tools/phpstan-deprecation-rules}"

# runs a check in the background: check <name> <command> ...
check() {
  local name="$1"
  shift
  ( "$@" >"${results}/${name}.log" 2>&1; echo "$?" >"${results}/${name}.status" ) &
}

# compares the sources with the copy of the module in the shop
sameAsInShop() {
  local moduleName installed
  moduleName="$(sed -n 's/.*<module name="\([A-Za-z0-9]*_[A-Za-z0-9]*\)".*/\1/p' src/etc/module.xml | head -n 1)"
  installed="$(php -r '
    require $argv[1] . "/app/autoload.php";
    echo (new Magento\Framework\Component\ComponentRegistrar())->getPath("module", $argv[2]);
  ' "${magentoRoot}" "${moduleName}")"
  if [[ -z "${installed}" ]]; then
    echo "${moduleName} is not installed in the shop, install or copy it first"
    return 1
  fi
  diff -rq src "${installed}" || { echo "Update the module in the shop first: ${installed}"; return 1; }
}

phpUnit() {
  [[ -d src/Test/Unit ]] || { echo "No unit tests"; return 0; }
  "${magentoRoot}/vendor/bin/phpunit" -c phpunit.xml --colors=never | tee "${results}/phpunit.out"
  [[ "${PIPESTATUS[0]}" -eq 0 ]] || return 1
  ! grep -qE '^(OK, but|Tests: .*(PHPUnit (Notices|Deprecations|Warnings)|Notices|Deprecations))' "${results}/phpunit.out"
}

modules=()
for module in "$@"; do
  modules+=("$(cd "${module}" && pwd)") || exit 1
done

failed=0
for module in "${modules[@]}"; do
  cd "${module}" || exit 1
  name="$(basename "${PWD}")"
  missing=()
  results="$(mktemp -d)"
  export MAGENTO_ROOT="${magentoRoot}"

  check "installed-copy" sameAsInShop
  check "coding-standard" "${magentoRoot}/vendor/bin/phpcs"
  check "xml-schemas" php "${tools}/check-xml-schemas.php" . "${magentoRoot}"
  check "static-files" php "${tools}/check-static-files.php" . "${magentoRoot}"
  check "code-conventions" "${tools}/check-code-conventions.sh" .
  check "static-analysis" "${magentoRoot}/vendor/bin/phpstan" analyse -c phpstan.neon --no-progress --memory-limit=2G
  check "unit-tests" phpUnit

  if command -v npm >/dev/null; then
    check "javascript" "${tools}/check-eslint.sh" . "${magentoRoot}"
  else
    missing+=("javascript")
  fi
  if command -v phpcpd >/dev/null; then
    check "duplicated-code" "${tools}/check-duplicated-code.sh" . "$(command -v phpcpd)" "${magentoRoot}"
  else
    missing+=("duplicated-code")
  fi
  if command -v rector >/dev/null; then
    check "php-syntax" "${tools}/check-php-syntax.sh" . "${magentoRoot}" "$(command -v rector)"
  else
    missing+=("php-syntax")
  fi
  if command -v cspell >/dev/null; then
    check "spelling" "${tools}/check-spelling.sh" . "$(command -v cspell)"
  else
    missing+=("spelling")
  fi
  if [[ -d "${deprecationsDir}/vendor" ]]; then
    check "deprecated-code" "${tools}/check-deprecations.sh" "${deprecationsDir}" . "${magentoRoot}"
  else
    missing+=("deprecated-code")
  fi
  wait

  # in a copy, because PHPStan must not find a vendor directory in the module
  if command -v composer-require-checker >/dev/null; then
    mkdir "${results}/copy"
    cp -r composer.json src "${results}/copy/"
    ln -s "${magentoRoot}/vendor" "${results}/copy/vendor"
    check "dependencies" "${tools}/check-composer-requirements.sh" "$(command -v composer-require-checker)" \
      "${results}/copy"
    wait
  else
    missing+=("dependencies")
  fi

  passed=0
  for status in "${results}"/*.status; do
    checkName="$(basename "${status}" .status)"
    if [[ "$(cat "${status}")" == "0" ]]; then
      passed=$((passed + 1))
    else
      failed=1
      echo "== ${name}: ${checkName} failed"
      tail -n 40 "${results}/${checkName}.log"
    fi
  done
  echo "== ${name}: ${passed} checks passed${missing[*]:+, not run: ${missing[*]}}"
done

exit "${failed}"
