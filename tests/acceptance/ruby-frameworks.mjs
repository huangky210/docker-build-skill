// Exercise the generated Ruby template, including the normal Rails and Rack entrypoints.
const gems = `source 'https://rubygems.org'
gem 'rack', '~> 3.1'
gem 'rackup', '~> 2.2'
gem 'webrick', '~> 1.9'
`;

const exercise = `
require 'rack/mock'
client = Rack::MockRequest.new(app)
health = client.get('/health', 'HTTP_HOST' => '127.0.0.1')
abort("health: #{health.status} #{health.body}") unless health.status == 200 && health.body == 'ok'
answer = client.get('/answer', 'HTTP_HOST' => '127.0.0.1')
abort("answer: #{answer.status} #{answer.body}") unless answer.status == 200 && answer.body == '42'
`;

function fixture(files) {
  return {
    autoStack: 'ruby', language: 'Ruby', files, port: 8181, health: '/health', answer: '42',
    args: ['--port', '8181', '--test', 'bundle exec ruby verify.rb'],
  };
}

export const rubyFrameworks = {
  rails: fixture({
    // Railties provides Rails::Application, the server CLI and Action Pack without a database.
    Gemfile: gems + "gem 'railties', '~> 7.2.0'\n",
    'bin/rails': `#!/usr/bin/env ruby
APP_PATH = File.expand_path('../config/application', __dir__)
require_relative '../config/boot'
require 'rails/commands'
`,
    'config/boot.rb': `ENV['BUNDLE_GEMFILE'] ||= File.expand_path('../Gemfile', __dir__)
require 'bundler/setup'
`,
    'config/application.rb': `require_relative 'boot'
require 'rails'
require 'action_controller/railtie'

module AnswerService
  class Application < Rails::Application
    config.load_defaults 7.2
    config.api_only = true
    config.eager_load = false
  end
end
`,
    'config/environment.rb': `require_relative 'application'
Rails.application.initialize!
`,
    'config/routes.rb': `Rails.application.routes.draw do
  get '/health', to: 'answers#health'
  get '/answer', to: 'answers#show'
end
`,
    'app/controllers/answers_controller.rb': `class AnswersController < ActionController::API
  def health
    render plain: 'ok'
  end

  def show
    response.set_header('X-Controller', self.class.name)
    render plain: (6 * 7).to_s
  end
end
`,
    'config.ru': `require_relative 'config/environment'
run Rails.application
`,
    'verify.rb': `require_relative 'config/environment'
app = Rails.application
abort 'missing Rails application' unless app.is_a?(Rails::Application)
route = app.routes.recognize_path('/answer', method: :get)
abort 'wrong controller route' unless route.values_at(:controller, :action) == ['answers', 'show']
${exercise}
abort 'controller did not run' unless answer['X-Controller'] == 'AnswersController'
puts "Rails #{Rails.version} AnswersController#show returned #{answer.body}"
`,
  }),
  rack: fixture({
    Gemfile: gems,
    'config.ru': `require_relative 'answer_service'
run AnswerService.new
`,
    'answer_service.rb': `class AnswerService
  def call(env)
    case env.fetch('PATH_INFO')
    when '/health' then [200, {'content-type' => 'text/plain'}, ['ok']]
    when '/answer' then [200, {'content-type' => 'text/plain'}, [(6 * 7).to_s]]
    else [404, {'content-type' => 'text/plain'}, ['not found']]
    end
  end
end
`,
    'verify.rb': `require 'rack'
app = Rack::Builder.parse_file('config.ru')
app = app.first if app.is_a?(Array)
${exercise}
abort 'wrong missing route' unless client.get('/missing').status == 404
puts "Rack #{Rack.release} config.ru returned #{answer.body}"
`,
  }),
};
