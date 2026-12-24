/*
 * Headless runner for the jQuery QUnit browser suite (test/index.html).
 *
 * jQuery 1.11 only ships a browser test page (run upstream through TestSwarm),
 * so CI drives that page in headless Chrome and prints one line per QUnit test
 * plus a final summary. Exit code is non-zero when any test fails or the suite
 * does not finish.
 *
 * Usage: NODE_PATH=<dir with puppeteer-core> CHROME_BIN=<chrome> \
 *        node test/seal-qunit-runner.js http://127.0.0.1:8000/test/index.html
 */
/* eslint-disable */
"use strict";

var puppeteer = require( "puppeteer-core" );

var url = process.argv[ 2 ] || "http://127.0.0.1:8000/test/index.html";
var chromeBin = process.env.CHROME_BIN || "google-chrome";
var timeoutMs = parseInt( process.env.QUNIT_TIMEOUT_MS || "1500000", 10 );

var PREFIX = "__SEAL_QUNIT__";

// Tests excluded from this headless run, keyed "<module>: <test name>". Each one
// exercises behaviour that current Chrome changed after 2014; none fails because
// of jQuery itself, and every other test in their modules still runs.
var SKIP = {
	"support: Check CSP (https://developer.mozilla.org/en-US/docs/Security/CSP) restrictions":
		"current Chrome reports jQuery 1.11's setAttribute('on<event>') support probe as an " +
		"inline-event-handler CSP violation, so csp-log.php is always hit",
	"ajax: #14379 - jQuery.ajax() on unload":
		"Chrome 80+ forbids synchronous XHR during page dismissal (unload), so the request " +
		"always errors",
	"offset: fractions (see #7730 and #7885)":
		"Chrome's LayoutNG snaps positions to 1/64px, so offset() returns 999.984375 instead " +
		"of the integer the test expects"
};

function hookQUnit( prefix, skip ) {
	var real;
	function send( type, data ) {
		console.log( prefix + JSON.stringify( { type: type, data: data } ) );
	}
	function wrapForSkip( Q, fn ) {
		var orig = window[ fn ];
		window[ fn ] = function( name ) {
			var key = ( Q.config.currentModule || "" ) + ": " + name;
			if ( Object.prototype.hasOwnProperty.call( skip, key ) ) {
				send( "skip", { key: key, reason: skip[ key ] } );
				return;
			}
			return orig.apply( this, arguments );
		};
	}
	function register( Q ) {
		var failures = [];
		wrapForSkip( Q, "test" );
		wrapForSkip( Q, "asyncTest" );
		Q.log( function( d ) {
			if ( !d.result ) {
				failures.push( {
					message: d.message,
					expected: String( d.expected ),
					actual: String( d.actual ),
					source: d.source ? String( d.source ).split( "\n" )[ 0 ] : ""
				} );
			}
		} );
		Q.testDone( function( d ) {
			send( "testDone", {
				module: d.module, name: d.name, failed: d.failed,
				passed: d.passed, total: d.total, duration: d.duration,
				failures: failures
			} );
			failures = [];
		} );
		Q.done( function( d ) {
			send( "done", d );
		} );
	}
	if ( window.parent !== window ) {
		return;
	}
	Object.defineProperty( window, "QUnit", {
		configurable: true,
		enumerable: true,
		get: function() { return real; },
		set: function( v ) {
			real = v;
			try { register( v ); } catch ( e ) { send( "error", String( e ) ); }
		}
	} );
}

( async function() {
	var browser = await puppeteer.launch( {
		executablePath: chromeBin,
		headless: "new",
		args: [
			"--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-proxy-server",

			// The suite (#10080, #14379) relies on unload handlers, which current
			// Chrome deprecates; keep them firing as in the browsers of 2014.
			"--disable-features=DeprecateUnload,DeprecateUnloadByAllowList"
		]
	} );
	var page = await browser.newPage();
	var tests = [];
	var skipped = [];
	var finished;
	var donePromise = new Promise( function( resolve ) { finished = resolve; } );

	page.on( "console", function( msg ) {
		var text = msg.text(), evt, t, status;
		if ( text.indexOf( PREFIX ) !== 0 ) {
			if ( /Content Security Policy/.test( text ) ) {
				console.log( "browser console: " + text );
			}
			return;
		}
		evt = JSON.parse( text.slice( PREFIX.length ) );
		if ( evt.type === "testDone" ) {
			t = evt.data;
			tests.push( t );
			status = t.failed ? "not ok" : "ok";
			console.log( status + " " + tests.length + " - " + t.module + ": " + t.name +
				" (" + t.passed + "/" + t.total + " assertions, " + t.duration + "ms)" );
			t.failures.forEach( function( f ) {
				console.log( "    # FAILED: " + ( f.message || "" ) + " | expected: " +
					f.expected + " | actual: " + f.actual + ( f.source ? " | " + f.source : "" ) );
			} );
		} else if ( evt.type === "skip" ) {
			skipped.push( evt.data );
		} else if ( evt.type === "done" ) {
			finished( evt.data );
		} else {
			console.log( "runner error: " + evt.data );
		}
	} );
	page.on( "pageerror", function( err ) {
		console.log( "page error: " + err.message );
	} );

	await page.evaluateOnNewDocument( hookQUnit, PREFIX, SKIP );
	console.log( "Running " + url + " in " + ( await browser.version() ) );
	await page.goto( url, { waitUntil: "domcontentloaded", timeout: 120000 } );

	var timer;
	var result = await Promise.race( [
		donePromise,
		new Promise( function( resolve ) {
			timer = setTimeout( function() { resolve( null ); }, timeoutMs );
		} )
	] );
	clearTimeout( timer );
	await browser.close();

	var failedTests = tests.filter( function( t ) { return t.failed; } );
	console.log( "" );
	console.log( "========== jQuery QUnit summary ==========" );
	if ( !result ) {
		console.log( "Suite did not finish within " + timeoutMs + "ms (" + tests.length + " tests reported)" );
		process.exit( 2 );
	}
	failedTests.forEach( function( t ) {
		console.log( "FAILED TEST: " + t.module + ": " + t.name + " (" + t.failed + " failed assertions)" );
	} );
	console.log( "Tests: " + ( tests.length - failedTests.length ) + " passed, " +
		failedTests.length + " failed, " + tests.length + " total" );
	console.log( "Assertions: " + result.passed + " passed, " + result.failed + " failed, " +
		result.total + " total (" + result.runtime + "ms)" );
	skipped.forEach( function( s ) {
		console.log( "SKIPPED TEST: " + s.key + " -- reason: " + s.reason );
	} );
	console.log( "Skipped: " + skipped.length + " tests" );
	if ( skipped.length !== Object.keys( SKIP ).length ) {
		console.log( "Skip list out of date: expected " + Object.keys( SKIP ).length + " skips" );
		process.exit( 4 );
	}
	process.exit( failedTests.length || result.failed || !tests.length ? 1 : 0 );
} )().catch( function( e ) {
	console.error( e );
	process.exit( 3 );
} );
